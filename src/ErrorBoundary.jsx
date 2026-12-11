import { Component } from "react";

// Without this, any error while drawing a screen leaves a completely blank page.
// Now the page shows what went wrong (so it can be screenshotted) and a way out.
export default class ErrorBoundary extends Component {
  constructor(props){ super(props); this.state = { error:null }; }
  static getDerivedStateFromError(error){ return { error }; }
  componentDidCatch(error, info){ console.error("Screen crashed:", error, info?.componentStack); }
  render(){
    const { error } = this.state;
    if(!error) return this.props.children;
    const msg = String(error?.message || error);
    const where = String(error?.stack || "").split("\n").slice(0,4).join("\n");
    return (
      <div style={{maxWidth:520,margin:"40px auto",padding:16,fontFamily:"system-ui,sans-serif"}}>
        <div style={{fontSize:18,fontWeight:800,marginBottom:6}}>⚠️ This screen hit a problem</div>
        <div style={{fontSize:13,color:"#475569",marginBottom:10}}>
          Your saved data is not affected. Take a screenshot of this message and send it, then reload.
        </div>
        <pre style={{whiteSpace:"pre-wrap",wordBreak:"break-word",background:"#fef2f2",border:"1px solid #fecaca",borderRadius:8,padding:10,fontSize:12,color:"#991b1b"}}>{msg}{"\n\n"}{where}{"\n\n"}{typeof window!=="undefined"?window.location.pathname:""}</pre>
        <div style={{display:"flex",gap:8,marginTop:10}}>
          <button onClick={()=>window.location.reload()} style={{padding:"10px 16px",borderRadius:8,border:"none",background:"#0f172a",color:"#fff",fontWeight:700}}>Reload</button>
          <button onClick={()=>{ window.location.href="/"; }} style={{padding:"10px 16px",borderRadius:8,border:"1px solid #cbd5e1",background:"#fff",fontWeight:700}}>Go to start</button>
        </div>
      </div>
    );
  }
}
