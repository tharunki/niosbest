const productId=new URLSearchParams(location.search).get('product');
const buy=document.getElementById('buy'),statusText=document.getElementById('status'),download=document.getElementById('download');
let payment=null,receipt=null;
async function api(path,data){const r=await fetch(path,data?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)}:{});const body=await r.json();if(!r.ok)throw new Error(body.error||'Request failed');return body}
function unlock(files){
  const many=files.length>1;buy.hidden=true;statusText.textContent=many?'Payment confirmed. Your '+files.length+' PDFs are ready. Download each one.':'Payment confirmed. Your PDF is ready to download.';
  download.replaceChildren(...files.map(file=>{const row=document.createElement('p'),link=document.createElement('a');link.href=file.href;link.textContent=many?'Download '+file.title:'Download your PDF';row.append(link);return row}));download.hidden=false;
}
async function finish(){try{const result=await api('/api/store/orders/'+payment.id+'/complete',receipt||{});unlock(result.downloads)}catch(e){statusText.textContent=e.message;buy.textContent='Retry payment verification';buy.disabled=false}}
function showPrice(product){
  const place=document.getElementById('price'),add=(tag,text)=>{const item=document.createElement(tag);item.textContent=text;place.append(item,' ')},rupees=value=>'₹'+value.toLocaleString('en-IN');
  place.replaceChildren();
  if(product.kind==='combo'){add('span','Special offer');place.firstChild.className='offer-ribbon';place.append(document.createElement('br'))}
  add('strong',rupees(product.price));
  if(product.kind!=='combo')return;
  add('mark',product.percent+'% off');add('small',product.offerName+': '+rupees(product.separately)+' if bought separately, so you save '+rupees(product.saving)+'.');
  document.getElementById('about').textContent='You get 3 PDFs: '+product.items.map(item=>item.title).join(', ')+'. No batch enrollment, subject-selection form or admission documents are required.';
}
async function load(){
  try{
    const combo=String(productId).startsWith('combo-'),data=await api(combo?'/api/store/combos':'/api/store/catalogue'),product=(combo?data.combos:data).find(p=>p.id===productId);
    if(combo&&product)Object.assign(product,{offerName:data.name,available:true});
    if(!product)throw new Error('Resource not found.');
    document.getElementById('title').textContent=product.title;showPrice(product);if(product.detail)statusText.textContent=product.detail+(product.questions?'.':', with worked answers.');
    const session=await fetch('/api/auth/me');
    if(!session.ok){buy.textContent='Sign in to continue';buy.disabled=false;buy.onclick=()=>location.href='/login?resource='+encodeURIComponent(productId);return}
    if(product.owned){unlock((await api('/api/store/orders',{productId})).downloads);return}
    if(product.partlyOwned){buy.hidden=true;statusText.textContent='You already own part of this combo, so buying the other PDFs one by one costs less. Go back to Resources to choose them.';return}
    if(!product.available){buy.textContent='PDF not uploaded yet';statusText.textContent='The academy must upload this subject PDF before purchase. You will not be charged.';return}
    buy.textContent='Pay ₹'+product.price.toLocaleString('en-IN');buy.disabled=false;
    buy.onclick=async()=>{
      buy.disabled=true;statusText.textContent='Preparing secure checkout…';
      try{
        if(receipt){await finish();return}
        payment=await api('/api/store/orders',{productId,price:product.price});
        if(payment.owned){unlock(payment.downloads);return}
        if(payment.provider==='mock'){
          buy.disabled=false;buy.textContent='Simulate test payment — no real charge';
          statusText.textContent='Development checkout only. Live payments are not enabled.';
          buy.onclick=()=>{buy.disabled=true;finish()};return;
        }
        if(!window.Razorpay)await new Promise((resolve,reject)=>{const script=document.createElement('script');script.src='https://checkout.razorpay.com/v1/checkout.js';script.onload=resolve;script.onerror=()=>reject(new Error('Payment checkout could not load.'));document.head.append(script)});
        const checkout=new Razorpay({key:payment.keyId,order_id:payment.orderId,amount:payment.amount,currency:'INR',name:'NIOS Best Education',description:product.title,handler:async result=>{receipt=result;await finish()},modal:{ondismiss:()=>{buy.disabled=false;statusText.textContent='Payment cancelled. You have not been granted download access.'}}});checkout.open();
      }catch(e){statusText.textContent=e.message;buy.disabled=false;if(e.message.startsWith('The price has changed')){buy.textContent='See the new price';buy.onclick=()=>location.reload()}}
    };
  }catch(e){statusText.textContent=e.message;buy.textContent='Unavailable'}
}
load();
