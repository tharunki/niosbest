import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { currentOffer, nextOffer } from './festival-offers.mjs';
// NIOS subject codes. They let the admin page match a PDF to its subject by file name.
const subjects = {
  '10':{Hindi:201,English:202,Mathematics:211,Science:212,'Social Science':213,'Data Entry Operations':229},
  '12':{Hindi:301,English:302,Mathematics:311,Physics:312,Chemistry:313,Biology:314,Economics:318,'Business Studies':319,Accountancy:320,History:315,Geography:316,'Political Science':317,'Data Entry Operations':336}
};
// Subjects with previous-year papers only. resource-sections.js shows the same list.
const pyqOnly = {
  '10':{Accountancy:224,'Business Studies':215,Economics:214,'Home Science':216,'Indian Culture and Heritage':223,Painting:225,Psychology:222,Tamil:237},
  '12':{'Computer Science':330,'Environmental Science':333,'Home Science':321,'Introduction to Law':338,'Mass Communication':335,'Military Studies':374,Painting:332,'Physical Education and Yog':373,Psychology:328,Sociology:331,Tamil:304,Tourism:337}
};
// More subjects with a study guide. Some have previous-year papers too.
const guideSubjects = {
  '10':{Accountancy:224,'Business Studies':215,Economics:214,'Home Science':216,'Indian Culture and Heritage':223,Painting:225,Psychology:222,Sanskrit:209,Tamil:237},
  '12':{'Computer Science':330,'Environmental Science':333,'Home Science':321,'Mass Communication':335,Painting:332,Psychology:328,Sociology:331,Tamil:304}
};
// Important-question books: subject code, number of questions, and the mediums they come in.
const important = {
  '10':{English:[202,400,['English']],Mathematics:[211,367,['English']],Science:[212,488,['English']],'Social Science':[213,411,['English']],'Business Studies':[215,325,['English', 'Tamil']],'Home Science':[216,376,['English', 'Tamil']],Painting:[225,150,['English', 'Tamil']],'Data Entry Operations':[229,150,['English', 'Tamil']],Tamil:[237,525,['Tamil']]},
  '12':{English:[302,185,['English']],Tamil:[304,295,['Tamil']],Mathematics:[311,335,['English']],Physics:[312,210,['English']],Chemistry:[313,240,['English']],Biology:[314,225,['English']],History:[315,280,['English', 'Tamil']],Geography:[316,205,['English', 'Tamil']],'Political Science':[317,315,['English', 'Tamil']],Economics:[318,230,['English']],'Business Studies':[319,190,['English', 'Tamil']],Accountancy:[320,310,['English', 'Tamil']],'Home Science':[321,270,['English', 'Tamil']],Psychology:[328,175,['English']],'Computer Science':[330,230,['English']],Sociology:[331,295,['English']],Painting:[332,150,['English', 'Tamil']],'Data Entry Operations':[336,95,['English', 'Tamil']]}
};
// Solved TMAs were removed from the shop on 2 January 2027. None was ever uploaded or sold.
const kinds={study:['Study guide',689],pyq:['PYQs',789]};
const importantPrice=889;
export const catalogue = [...Object.keys(subjects).flatMap(level=>Object.entries({...subjects[level],...pyqOnly[level],...guideSubjects[level]}).flatMap(([subject,code])=>Object.entries(kinds).filter(([kind])=>subject in subjects[level]||(kind==='pyq'&&subject in pyqOnly[level])||(kind==='study'&&subject in guideSubjects[level])).map(([kind,[label,price]])=>({
  id:kind+'-'+level+'-'+subject.toLowerCase().replaceAll(' ','-'),kind,level,subject,code,price,
  title:'Class '+level+' '+subject+' '+label
})))),...Object.entries(important).flatMap(([level,books])=>Object.entries(books).flatMap(([subject,[code,questions,mediums]])=>mediums.map(medium=>({
  id:'important-'+level+'-'+subject.toLowerCase().replaceAll(' ','-')+'-'+medium.toLowerCase(),kind:'important',level,subject,medium,code,questions,price:importantPrice,
  title:'Class '+level+' '+subject+' Important questions'+(subject===medium?'':' ('+medium+' medium)')
}))))];
// One subject's study guide, PYQs and important questions together. The saving is real: each PDF is also sold alone at its full price.
export const comboPrice=1999;
export const combos=catalogue.filter(p=>p.kind==='important').flatMap(book=>{
  const items=[...['study','pyq'].map(kind=>catalogue.find(p=>p.kind===kind&&p.level===book.level&&p.subject===book.subject)),book];
  if(items.some(item=>!item))return[];
  const separately=items.reduce((total,item)=>total+item.price,0),both=catalogue.filter(p=>p.kind==='important'&&p.level===book.level&&p.subject===book.subject).length>1;
  return[{id:book.id.replace('important-','combo-'),kind:'combo',level:book.level,subject:book.subject,medium:book.medium,code:book.code,price:comboPrice,separately,saving:separately-comboPrice,percent:Math.floor((separately-comboPrice)*100/separately),
    title:'Class '+book.level+' '+book.subject+' Combo'+(both?' ('+book.medium+' important questions)':''),items:items.map(item=>item.id)}];
});
// "..._2021-2026_10_Solved_Papers.pdf" or "..._38_Lessons_293_Pages.pdf" describes itself, so the page never claims more than the file holds.
export function fileDetail(fileName){const guide=/_(\d{1,2})_Lessons_(\d{1,4})_Pages/i.exec(String(fileName||''));if(guide)return`${guide[1]} lessons, ${guide[2]} pages`;const match=/(20\d\d)-(20\d\d)_(\d{1,2})_Solved_Papers/i.exec(String(fileName||''));return match?`${match[3]} solved papers, ${match[1]}\u2013${match[2]}`:''}
const maximumPdfBytes=12*1024*1024;
const paymentProvider=()=>String(process.env.PAYMENT_PROVIDER||'mock').trim().toLowerCase();
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const auditId=()=>`audit_${randomBytes(9).toString('hex')}`;

// The main Razorpay webhook is intentionally shared by course and PDF purchases.
// This helper validates and records only a resource order that was explicitly
// tagged when it was created. It never trusts an amount, product, or user ID
// supplied by the webhook beyond using the locally stored order as the source
// of truth.
export function captureResourceOrder(state,capture){
  const orderId=String(capture?.notes?.academyResourceOrderId||'');
  if(!orderId)return null;
  const order=(state.resourceOrders||[]).find(item=>item.id===orderId&&item.provider==='razorpay');
  if(!order)fail(404,'Resource payment order not found.');
  if(!order.providerOrderId||String(capture.order_id||'')!==order.providerOrderId)fail(409,'Resource payment order mismatch.');
  if(capture.status!=='captured'||Number(capture.amount)!==Number(order.amount)||String(capture.currency||'').toUpperCase()!==String(order.currency||'').toUpperCase())fail(409,'Captured resource payment amount or currency does not match this order.');
  if(!capture.id)fail(422,'The resource payment is missing its provider reference.');
  if(order.status==='CAPTURED'){
    if(order.providerReference&&order.providerReference!==capture.id)fail(409,'A different payment was already recorded for this resource order.');
    return {order,duplicate:true};
  }
  order.status='CAPTURED';order.providerReference=capture.id;order.capturedAt=new Date().toISOString();
  state.audit??=[];state.audit.push({id:auditId(),action:'store.payment-captured',orderId:order.id,userId:order.userId,providerReference:capture.id,at:order.capturedAt,source:'razorpay-webhook'});
  return {order,duplicate:false};
}

const checkout=(order,keyId)=>({id:order.id,provider:order.provider,amount:order.amount,orderId:order.providerOrderId,keyId:order.provider==='razorpay'?keyId:undefined});
export async function resourceStore(request,response,url,ctx) {
  const path=url.pathname, method=request.method;
  if(!path.startsWith('/api/store/'))return false;
  const {readState,updateState,readCurrentSession,requireAdmin,body,send,storage,filePayload,uid,isProduction}=ctx;
  const state=await readState(), products=state.storeFiles||{}, orders=state.resourceOrders||[];
  const session=await readCurrentSession(request,state);
  const user=()=>{if(!session)fail(401,'Sign in to purchase this PDF.');return session.sub};
  // A paid combo opens each of its PDFs.
  const includes=id=>combos.find(c=>c.id===id)?.items||[id];
  const paid=new Set(session?orders.filter(o=>o.userId===session.sub&&o.status==='CAPTURED').flatMap(o=>includes(o.productId)):[]);
  const owned=id=>includes(id).every(item=>paid.has(item));
  const downloads=id=>includes(id).map(item=>({title:catalogue.find(p=>p.id===item).title,href:'/api/store/downloads/'+item}));
  // A test date works on a private copy only. The live site always uses today.
  const testDate=isProduction?'':process.env.FESTIVAL_TEST_DATE,now=testDate?new Date(testDate):new Date();
  const product=id=>catalogue.find(p=>p.id===id)||fail(404,'Resource not found.');
  if(method==='GET'&&path==='/api/store/combos'){
    let admin=false;try{await requireAdmin(request,state);admin=true}catch{/* visitors see only today's name */}
    const title=id=>catalogue.find(p=>p.id===id).title;
    send(response,200,{name:currentOffer(now)?.name||'Combo Offer',combos:combos.filter(c=>c.items.every(id=>products[id])).map(c=>({...c,items:c.items.map(id=>({title:title(id),owned:owned(id)})),owned:owned(c.id),partlyOwned:c.items.some(owned)})),...(admin?{next:nextOffer(now)}:{})});return true;
  }
  if(method==='GET'&&path==='/api/store/catalogue'){
    send(response,200,catalogue.map(p=>({...p,available:Boolean(products[p.id]),detail:p.questions&&products[p.id]?p.questions+' questions with detailed answers':fileDetail(products[p.id]?.fileName),owned:owned(p.id)})));return true;
  }
  const upload=path.match(/^\/api\/store\/files\/([^/]+)$/);
  if(method==='PUT'&&upload){
    await requireAdmin(request,state);const p=product(upload[1]),file=filePayload(await body(request,17_000_000),maximumPdfBytes);
    if(file.mimeType!=='application/pdf'||file.bytes.subarray(0,5).toString()!=='%PDF-')fail(422,'Upload a genuine PDF file.');
    const key='store/'+p.id+'/'+uid('pdf')+'.pdf';await storage.put(key,file.bytes,'application/pdf');
    await updateState(s=>{s.storeFiles??={};s.storeFiles[p.id]={key,fileName:file.fileName};s.audit.push({id:uid('audit'),action:'store.pdf-uploaded',productId:p.id,at:new Date().toISOString()})});
    send(response,200,{available:true});return true;
  }
  const download=path.match(/^\/api\/store\/downloads\/([^/]+)$/);
  if(method==='GET'&&download){
    user();const p=product(download[1]);
    if(!owned(p.id))fail(403,'Purchase this resource before downloading.');
    const file=products[p.id];if(!file)fail(404,'PDF not available.');
    const stored=await storage.get(file.key);
    response.writeHead(200,{'content-type':'application/pdf','cache-control':'private, no-store','content-disposition':'attachment; filename="'+p.id+'.pdf"'});
    response.end(stored.bytes);return true;
  }
  if(method==='POST'&&path==='/api/store/orders'){
    const userId=user(),input=await body(request),p=combos.find(c=>c.id===input.productId)||product(input.productId);
    if(includes(p.id).some(id=>!products[id]))fail(409,'The academy has not uploaded this PDF yet. You have not been charged.');
    if(owned(p.id)){send(response,200,{owned:true,downloads:downloads(p.id)});return true}
    if(p.kind==='combo'&&p.items.some(owned))fail(409,'You already own part of this combo, so buying the other PDFs one by one costs less. You have not been charged.');
    if(input.price!==undefined&&input.price!==p.price)fail(409,'The price has changed to ₹'+p.price.toLocaleString('en-IN')+' since you opened this page. You have not been charged.');
    const provider=paymentProvider();
    if(!['mock','razorpay'].includes(provider)||(isProduction&&provider==='mock'))fail(503,'Live payments are not configured.');
    const existing=orders.find(item=>item.userId===userId&&item.productId===p.id&&item.provider===provider&&item.amount===p.price*100&&item.status==='CREATED'&&(provider!=='razorpay'||(item.providerOrderId&&item.providerKeyId===process.env.RAZORPAY_KEY_ID)));
    if(existing){send(response,200,{...checkout(existing,process.env.RAZORPAY_KEY_ID),reused:true});return true}
    const order={id:uid('resource'),userId,productId:p.id,amount:p.price*100,currency:'INR',status:'CREATED',provider};
    await updateState(s=>{s.resourceOrders??=[];s.resourceOrders.push(order);s.audit??=[];s.audit.push({id:uid('audit'),action:'store.payment-order-created',orderId:order.id,userId,productId:p.id,at:new Date().toISOString()})});
    if(provider==='razorpay'){
      if(!process.env.RAZORPAY_KEY_ID||!process.env.RAZORPAY_KEY_SECRET)fail(503,'Razorpay is not configured.');
      let upstream;
      try{upstream=await fetch('https://api.razorpay.com/v1/orders',{method:'POST',headers:{authorization:'Basic '+Buffer.from(process.env.RAZORPAY_KEY_ID+':'+process.env.RAZORPAY_KEY_SECRET).toString('base64'),'content-type':'application/json'},body:JSON.stringify({amount:order.amount,currency:'INR',receipt:order.id,notes:{academyResourceOrderId:order.id}}),signal:AbortSignal.timeout(15000)})}catch{upstream=null}
      if(!upstream?.ok){await updateState(s=>{const current=(s.resourceOrders||[]).find(item=>item.id===order.id);if(current){current.status='FAILED';current.failureReason='provider-order-creation-failed';current.updatedAt=new Date().toISOString()}});fail(502,'Could not create payment order.');}
      order.providerOrderId=(await upstream.json()).id;
      if(!order.providerOrderId){await updateState(s=>{const current=(s.resourceOrders||[]).find(item=>item.id===order.id);if(current){current.status='FAILED';current.failureReason='provider-order-id-missing';current.updatedAt=new Date().toISOString()}});fail(502,'Payment provider did not return an order ID.');}
      await updateState(s=>{const current=(s.resourceOrders||[]).find(item=>item.id===order.id);if(current){current.providerOrderId=order.providerOrderId;current.providerKeyId=process.env.RAZORPAY_KEY_ID;current.updatedAt=new Date().toISOString()}});
    }
    send(response,201,checkout(order,process.env.RAZORPAY_KEY_ID));return true;
  }
  const complete=path.match(/^\/api\/store\/orders\/([^/]+)\/complete$/);
  if(method==='POST'&&complete){
    const userId=user(),order=orders.find(o=>o.id===complete[1]&&o.userId===userId);
    if(!order)fail(404,'Order not found.');
    if(order.status!=='CAPTURED'){
      let providerReference=null;
      if(order.provider==='mock'){if(isProduction||paymentProvider()!=='mock')fail(403,'Test payment is disabled.')}
      else {
        const input=await body(request),secret=process.env.RAZORPAY_KEY_SECRET;
        if(!secret||input.razorpay_order_id!==order.providerOrderId)fail(403,'Payment order mismatch.');
        const expected=createHmac('sha256',secret).update(order.providerOrderId+'|'+input.razorpay_payment_id).digest('hex');
        const supplied=String(input.razorpay_signature||'');
        const given=Buffer.from(supplied),wanted=Buffer.from(expected);if(given.length!==wanted.length||!timingSafeEqual(given,wanted))fail(403,'Invalid payment signature.');
        const upstream=await fetch('https://api.razorpay.com/v1/payments/'+encodeURIComponent(input.razorpay_payment_id),{headers:{authorization:'Basic '+Buffer.from(process.env.RAZORPAY_KEY_ID+':'+secret).toString('base64')},signal:AbortSignal.timeout(15000)});
        if(!upstream.ok)fail(502,'Could not verify payment.');
        const paid=await upstream.json();
        if(paid.status!=='captured'||paid.amount!==order.amount||paid.currency!=='INR'||paid.order_id!==order.providerOrderId)fail(409,'Payment is not captured for the correct amount yet. Retry verification shortly.');
        providerReference=String(input.razorpay_payment_id||'');
      }
      await updateState(s=>{const current=s.resourceOrders.find(o=>o.id===order.id);if(!current)fail(404,'Order not found.');if(current.status==='CAPTURED')return;current.status='CAPTURED';current.providerReference=providerReference||current.providerReference||null;current.capturedAt=new Date().toISOString();s.audit.push({id:uid('audit'),action:'store.payment-captured',orderId:order.id,userId,providerReference:current.providerReference,at:current.capturedAt,source:order.provider==='razorpay'?'browser-verification':'development-mock'})});
    }
    send(response,200,{download:downloads(order.productId)[0].href,downloads:downloads(order.productId)});return true;
  }
  send(response,404,{error:'Store endpoint not found.'});return true;
}
