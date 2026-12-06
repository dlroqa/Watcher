// Synthetic engine used only by the GitHub Actions container rehearsal.
const http=require('node:http');
const server=http.createServer(async(req,res)=>{
  if(req.method==='GET'&&req.url==='/v1/models'){
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'fixture-local'}]}));return;
  }
  if(req.method==='POST'&&req.url==='/v1/chat/completions'&&!req.headers.authorization){
    let body='';for await(const chunk of req)body+=chunk;
    if(JSON.parse(body).model!=='fixture-local'){res.writeHead(400);res.end();return;}
    res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: {"choices":[{"delta":{"content":"fixture local response"}}]}\n\ndata: [DONE]\n\n');return;
  }
  res.writeHead(404);res.end();
});
server.listen('/socket/engine.sock');
