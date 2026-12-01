/** Bound application JSON before decoding it, including responses without Content-Length. */
export async function boundedProgramJson(response:Response,maximumBytes:number):Promise<unknown>{
  if(!response.ok||!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??'')){
    await response.body?.cancel();throw Error('Unexpected upstream response');
  }
  const reader=response.body?.getReader();
  if(!reader)throw Error('Empty upstream response');
  const chunks:Uint8Array[]=[];let length=0;
  try{
    for(;;){const result=await reader.read();if(result.done)break;
      length+=result.value.length;
      if(length>maximumBytes){await reader.cancel();throw Error('Upstream response exceeds the permitted size');}
      chunks.push(result.value);
    }
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  }finally{reader.releaseLock();}
}
