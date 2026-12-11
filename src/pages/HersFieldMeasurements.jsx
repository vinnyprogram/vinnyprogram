import { useState, useEffect, useCallback, useRef } from "react";
import { isOpenBPStatus } from "../lib/bpStatus";
import { mergeBPAreas, pickBPTarget } from "../lib/bpPush";
import { createPortal } from "react-dom";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { logEvent as sharedLogEvent } from "../utils/debugLog";
import DebugLogButton from "../components/DebugLogButton";
import { useAuth } from "../context/AuthContext";
import { getMyCompany } from "../lib/myCompany";
import { compareFloors } from "../lib/floorSort";

function hersLog(msg){ sharedLogEvent(msg, "HERS Measurements"); }

// ── Same constants as insulation estimate ──
const DEFAULT_FLOORS = ["Floor","3rd","2nd","1st","Basement","Crawlspace"];
const AREA_TYPES = [
  "Roof Rafter w/ Strapping","Roof Rafter behind knee walls","Floor",
  "Exterior Wall","Demising Wall","Rim Joist","Concrete Wall",
  "Ceiling","Interior Walls","Fire Blocking","Other",
];
const THICK_OPTS = ["2x3","2x4","2x6","2x8","2x10","2x12","I-joist 14in","I-joist 16in","I-joist 18in"];
const R_VALS     = ["R-11","R-13","R-15","R-19","R-21","R-28","R-30","R-38","R-49","R-60"];
const ORIENTATIONS = ["N","NE","E","SE","S","SW","W","NW"];
// Standard architectural convention: walking clockwise around the building
// from the front, you hit Right, then Rear (opposite the front), then Left.
// Each step is 90° = 2 positions in the 8-point compass array above.
const SIDE_OFFSET = { Front:0, Right:2, Rear:4, Left:6 };

const C = {
  bg:"#f4f5f7", white:"#fff", ink:"#0f172a",
  muted:"#64748b", faint:"#94a3b8",
  border:"#e2e8f0", green:"#059669",
};
const I = {
  height:34, fontSize:14, borderRadius:6, border:`1px solid ${C.border}`,
  background:C.white, padding:"0 8px", boxSizing:"border-box",
  color:C.ink, outline:"none", width:"100%",
};
const Btn = {
  height:32, fontSize:12, borderRadius:6, border:`1px solid ${C.border}`,
  background:C.white, padding:"0 12px", cursor:"pointer", color:C.ink,
  whiteSpace:"nowrap", fontWeight:600,
};
const BtnD = {
  height:32, fontSize:12, borderRadius:6, border:"none",
  background:C.ink, padding:"0 14px", cursor:"pointer", color:"#fff",
  whiteSpace:"nowrap", fontWeight:700, display:"inline-flex", alignItems:"center",
};
const CARD = {
  background:C.white, borderRadius:10, border:`1px solid ${C.border}`,
  padding:"12px 14px", marginBottom:10,
};
const lbl = { fontSize:9, color:C.faint, fontWeight:700, textTransform:"uppercase", marginBottom:2 };

function fmt(n,d=1){ return Number(n||0).toLocaleString("en-US",{minimumFractionDigits:d,maximumFractionDigits:d}); }
function uid(){ return Date.now()+Math.random(); }
function parseArr(v){ return Array.isArray(v)?v:(typeof v==="string"?JSON.parse(v||"[]"):[]); }
function withId(x){ return {...x, id:x.id||uid()}; }

// ── Ekotrope Summary panel (live) ──
function EkotropeSummary({ floors, areas, bedrooms }) {
  const [open, setOpen] = useState(true);
  const totalCFA = floors.reduce((s,f)=>f.cfaInclude===false?s:s+(Number(f.width)||0)*(Number(f.length)||0),0);
  const totalVol = floors.reduce((s,f)=>s+(Number(f.width)||0)*(Number(f.length)||0)*(Number(f.height)||0),0);

  // Aggregate sqft by area type across all floors
  const byType = {};
  Object.values(areas).flat().forEach(a=>{
    if(!a.area_type||!a.sqft) return;
    const key = a.customLabel ? `${a.area_type} — ${a.customLabel}` : a.area_type;
    byType[key] = (byType[key]||0) + a.sqft;
  });

  return (
    <div style={{background:"#111827",borderRadius:12,padding:"12px 16px",marginBottom:12,
        boxShadow:"0 4px 20px rgba(0,0,0,.3)"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:open?12:0}}>
        <span style={{fontSize:10,fontWeight:800,color:"#e2e8f0",textTransform:"uppercase",letterSpacing:1}}>
          🟦 Ekotrope Summary
        </span>
        <button onClick={()=>setOpen(p=>!p)}
          style={{border:"none",background:"none",color:"#64748b",cursor:"pointer",fontSize:11,fontWeight:600}}>
          {open?"▲ Hide":"▼ Show"}
        </button>
      </div>
      {open && (
        <>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,marginBottom:12}}>
            {[["CFA",fmt(totalCFA,0),"ft²"],["Volume",fmt(totalVol,0),"ft³"],["Bedrooms",String(Number(bedrooms)||0),"rooms"]].map(([label,val,unit])=>(
              <div key={label} style={{background:"#1e2a3a",borderRadius:8,padding:"8px 10px",textAlign:"center"}}>
                <div style={{fontSize:9,color:"#64748b",fontWeight:700,textTransform:"uppercase",marginBottom:3}}>{label}</div>
                <div style={{fontSize:20,fontWeight:800,color:"#34d399",lineHeight:1}}>{val}</div>
                <div style={{fontSize:10,color:"#475569",marginTop:1}}>{unit}</div>
              </div>
            ))}
          </div>
          {Object.keys(byType).length>0 && (
            <>
              <div style={{fontSize:9,fontWeight:700,color:"#475569",textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>Areas</div>
              {Object.entries(byType).map(([type,sqft])=>(
                <div key={type} style={{display:"flex",justifyContent:"space-between",alignItems:"center",
                    padding:"4px 6px",borderRadius:5,background:"#1e2a3a",marginBottom:2}}>
                  <span style={{fontSize:11,color:"#94a3b8"}}>{type}</span>
                  <span style={{fontSize:12,fontWeight:700,color:"#34d399"}}>{fmt(sqft,0)} ft²</span>
                </div>
              ))}
            </>
          )}
        </>
      )}
    </div>
  );
}

// ── CFA / Volume floors editor ──
// Data stays a flat array (one row per measurement, each carrying a
// `label` field) so save() and EkotropeSummary don't need to change.
// This just PRESENTS those rows grouped by their label, as floor tabs,
// so you pick a floor once and add as many measurements to it as you
// need without retyping the floor name each time.
function FloorsEditor({ floors, onChange, onCommit, unitLabel }) {
  const floorLabels = [];
  floors.forEach(f=>{ if(!floorLabels.includes(f.label)) floorLabels.push(f.label); });
  const [activeLabel, setActiveLabel] = useState(floorLabels[0]||"");
  useEffect(()=>{
    if(!floorLabels.includes(activeLabel)) setActiveLabel(floorLabels[0]||"");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[floors]);

  function addFloor(){
    let n=floorLabels.length+1, label=`Floor ${n}`;
    while(floorLabels.includes(label)){ n++; label=`Floor ${n}`; }
    onChange([...floors,{id:uid(),label,width:"",length:"",height:"",cfaInclude:true}]);
    setActiveLabel(label);
    if(onCommit) onCommit();
  }
  function addMeasurement(label){
    onChange([...floors,{id:uid(),label,width:"",length:"",height:"",cfaInclude:true}]);
    if(onCommit) onCommit();
  }
  function renameFloor(oldLabel,newLabel){
    onChange(floors.map(f=>f.label===oldLabel?{...f,label:newLabel}:f));
    setActiveLabel(newLabel);
  }
  function removeFloor(label){ onChange(floors.filter(f=>f.label!==label)); if(onCommit) onCommit(); }
  function updRow(id,field,val){ onChange(floors.map(f=>f.id===id?{...f,[field]:val}:f)); }
  function removeRow(id){ onChange(floors.filter(f=>f.id!==id)); if(onCommit) onCommit(); }

  // Volume always counts every floor/space. CFA only counts floors marked
  // as conditioned — lets you record volume for a garage/vented attic/etc.
  // without it inflating the conditioned floor area total.
  const totalCFA = floors.reduce((s,f)=>f.cfaInclude===false?s:s+(Number(f.width)||0)*(Number(f.length)||0),0);
  const totalVol = floors.reduce((s,f)=>s+(Number(f.width)||0)*(Number(f.length)||0)*(Number(f.height)||0),0);
  const activeRows = floors.filter(f=>f.label===activeLabel);
  const floorCFA = activeRows.reduce((s,f)=>f.cfaInclude===false?s:s+(Number(f.width)||0)*(Number(f.length)||0),0);
  const floorVol = activeRows.reduce((s,f)=>s+(Number(f.width)||0)*(Number(f.length)||0)*(Number(f.height)||0),0);

  return (
    <div style={CARD}>
      <div style={{fontSize:11,fontWeight:700,color:C.faint,textTransform:"uppercase",letterSpacing:0.4,marginBottom:10}}>
        Floors / Levels — CFA &amp; Volume
      </div>

      {floorLabels.length>0 && (
        <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:10}}>
          {floorLabels.map(label=>(
            <button key={label} onClick={()=>setActiveLabel(label)}
              style={{padding:"5px 12px",borderRadius:16,fontSize:12,fontWeight:600,cursor:"pointer",
                border:`1px solid ${label===activeLabel?C.green:C.border}`,
                background:label===activeLabel?C.green:"#fff",
                color:label===activeLabel?"#fff":(label?C.muted:"#dc2626")}}>
              {label || "(unnamed)"}
            </button>
          ))}
        </div>
      )}

      {activeRows.length>0 && (
        <div style={{border:`1px solid ${C.border}`,borderRadius:8,padding:"10px 12px",marginBottom:10}}>
          <div style={{display:"flex",gap:6,marginBottom:10,alignItems:"center"}}>
            <input value={activeLabel} onChange={e=>renameFloor(activeLabel,e.target.value)} onBlur={onCommit}
              placeholder="e.g. 1st Floor" style={{...I,flex:1,height:32,fontSize:13,fontWeight:700}} />
            <button onClick={()=>removeFloor(activeLabel)} title="Delete this floor and all its measurements"
              style={{border:"none",background:"none",color:C.faint,cursor:"pointer",fontSize:16,flexShrink:0}}>✕</button>
          </div>

          <button onClick={()=>addMeasurement(activeLabel)}
            style={{...Btn,width:"100%",justifyContent:"center",marginBottom:12,fontSize:12,height:34,
              border:`1px dashed ${C.green}`,color:C.green,background:C.greenBg||"#f0fdf4"}}>
            + Add measurement to {activeLabel}{unitLabel?` (${unitLabel})`:""}
          </button>

          {activeRows.map((f,i)=>{
            const cfa=(Number(f.width)||0)*(Number(f.length)||0);
            const vol=cfa*(Number(f.height)||0);
            const counted=f.cfaInclude!==false;
            return (
              <div key={f.id} style={{borderTop:i>0?`1px dashed ${C.border}`:"none",paddingTop:i>0?10:0,marginTop:i>0?10:0}}>
                {activeRows.length>1 && (
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
                    <span style={{fontSize:11,color:C.faint,fontWeight:600}}>Measurement {i+1}</span>
                    <button onClick={()=>removeRow(f.id)} style={{border:"none",background:"none",color:C.faint,cursor:"pointer",fontSize:14}}>✕</button>
                  </div>
                )}
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:6,marginBottom:6}}>
                  <div><div style={lbl}>Width (ft)</div><input type="number" value={f.width} onChange={e=>updRow(f.id,"width",e.target.value)} onBlur={onCommit} style={{...I,height:30,fontSize:12,textAlign:"right"}} /></div>
                  <div><div style={lbl}>Length (ft)</div><input type="number" value={f.length} onChange={e=>updRow(f.id,"length",e.target.value)} onBlur={onCommit} style={{...I,height:30,fontSize:12,textAlign:"right"}} /></div>
                  <div><div style={lbl}>Height (ft)</div><input type="number" value={f.height} onChange={e=>updRow(f.id,"height",e.target.value)} onBlur={onCommit} style={{...I,height:30,fontSize:12,textAlign:"right"}} /></div>
                </div>
                <label style={{display:"flex",alignItems:"center",gap:6,marginBottom:6,cursor:"pointer"}}>
                  <input type="checkbox" checked={counted} onChange={e=>{ updRow(f.id,"cfaInclude",e.target.checked); if(onCommit) onCommit(); }}
                    style={{width:14,height:14,accentColor:C.green}} />
                  <span style={{fontSize:11,color:counted?C.muted:"#b45309",fontWeight:counted?400:600}}>
                    Counts toward CFA{!counted&&" — volume only (e.g. garage, vented attic)"}
                  </span>
                </label>
                <div style={{display:"flex",justifyContent:"space-between",fontSize:11,color:C.muted}}>
                  <span>CFA: <b style={{color:counted?C.green:C.faint,textDecoration:counted?"none":"line-through"}}>{fmt(cfa)} ft²</b></span>
                  <span>Volume: <b style={{color:C.green}}>{fmt(vol)} ft³</b></span>
                </div>
              </div>
            );
          })}

          {activeRows.length>1 && (
            <div style={{display:"flex",justifyContent:"space-between",marginTop:10,paddingTop:10,borderTop:`1px solid ${C.border}`,fontSize:12,fontWeight:700}}>
              <span>{activeLabel} CFA: <span style={{color:C.green}}>{fmt(floorCFA)} ft²</span></span>
              <span>{activeLabel} Volume: <span style={{color:C.green}}>{fmt(floorVol)} ft³</span></span>
            </div>
          )}
        </div>
      )}

      <button onClick={addFloor} style={Btn}>+ Add Floor/Level{unitLabel?` (${unitLabel})`:""}</button>
      {floors.length>0 && (
        <div style={{display:"flex",justifyContent:"space-between",marginTop:10,paddingTop:10,
            borderTop:`1px solid ${C.border}`,fontSize:13,fontWeight:700}}>
          <span>Total CFA: <span style={{color:C.green}}>{fmt(totalCFA)} ft²</span></span>
          <span>Total Volume: <span style={{color:C.green}}>{fmt(totalVol)} ft³</span></span>
        </div>
      )}
    </div>
  );
}

// ── Area card: the same card the insulation estimate uses, without prices ──
// (copied from the insulation estimate so the two stay the same: combo
// materials, spacing, options, optional/phase, per-area note, paint, a
// calculator that remembers what you typed). The only differences: no costs
// or custom prices, and square feet keep two decimals because the rating
// uses the exact number.
const OC_OPTS = ['3"cc','7"oc','8"oc','12"oc','16"oc','24"oc','open cell'];
const noArrow = { WebkitAppearance:"none", MozAppearance:"textfield" };
const AC = { ...C, greenBg:"#f0fdf4", chip:"#f1f5f9" };
const AI = {
  height: 22, fontSize: 11, borderRadius: 4, border: `1px solid ${C.border}`,
  background: C.white, padding: "0 5px", width: "100%",
  boxSizing: "border-box", color: C.ink, outline: "none",
  MozAppearance: "textfield",
};
function fmt0(n){ return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 }); }
// Display only: "R-30" shows as "R30"; the stored value keeps its dash.
function formatRValue(v){ return (v || "").replace(/-/g, ""); }

function AreaRow({ area, materials, onChange, onDelete, onCommit, areaTypes:baseAreaTypes, thickOpts:dbThickOpts, rVals:dbRVals, floors, activeFloor, onCopy, onMove, onSaveCustomAreaType, onSaveCustomThickOpt, onSaveCustomRVal, onMaterialAdded }) {
  // HERS has no pricing: no catalog price lookups, no custom per-sqft price.
  const matTypesLive = null;
  // One note per area: text an older version kept in the separate option note is folded in.
  useEffect(()=>{
    const on=(area.optional_note||"").trim();
    if(!on) return;
    const n=(area.note||"").trim();
    onChange("note",[...new Set([n,on].filter(Boolean))].join(" — "));
    onChange("optional_note","");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[area.optional_note]);
  const saveOptionsOnly = () => onCommit?.();
  const effectiveThickOpts = (dbThickOpts&&dbThickOpts.length>0) ? dbThickOpts : THICK_OPTS;
  const effectiveRVals     = (dbRVals&&dbRVals.length>0) ? dbRVals : R_VALS;
  const [expanded, setExpanded] = useState(!area._collapsed);
  const [copyMenuOpen, setCopyMenuOpen] = useState(false);
  const [copyTargets, setCopyTargets] = useState([]);

  // Calculator state is restored/persisted per-area so an in-progress
  // expression survives navigating to another page (or the phone
  // closing/reopening the browser) before you hit "=" and apply it.
  const calcStorageKey = `calc_state_${area.id ?? area.temp_id}`;
  const [calcOpen, setCalcOpen] = useState(()=>{
    try{ return JSON.parse(localStorage.getItem(calcStorageKey)||"null")?.open || false; }catch(e){ return false; }
  });
  const [calcExpr, setCalcExpr] = useState(()=>{
    try{ return JSON.parse(localStorage.getItem(calcStorageKey)||"null")?.expr || ""; }catch(e){ return ""; }
  });
  const [calcError, setCalcError] = useState(false);

  useEffect(()=>{
    try{
      if(calcOpen || calcExpr) localStorage.setItem(calcStorageKey, JSON.stringify({open:calcOpen, expr:calcExpr}));
      else localStorage.removeItem(calcStorageKey);
    }catch(e){}
  },[calcOpen, calcExpr]);
  const [movingTo, setMovingTo] = useState(false);

  useEffect(()=>{
    if(area._collapsed) setExpanded(false);
  },[area._collapsed]);

  const areaOptions = area.options||[];

  const XS = {
    height:30, fontSize:12, borderRadius:5, border:`1px solid ${AC.border}`,
    background:AC.white, padding:"0 4px", boxSizing:"border-box", color:AC.ink,
    minWidth:0, width:"100%",
  };
  const GS = {
    height:28, fontSize:12, border:"none", background:"transparent",
    padding:"0 2px", boxSizing:"border-box", color:AC.ink,
    minWidth:0, width:"100%", fontWeight:600,
    WebkitAppearance:"none", MozAppearance:"none", appearance:"none",
    backgroundImage:`url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6'%3E%3Cpath d='M0 0l5 6 5-6z' fill='%2364748b'/%3E%3C/svg%3E")`,
    backgroundRepeat:"no-repeat", backgroundPosition:"right 2px center", paddingRight:14, cursor:"pointer",
  };

  const matLines = (area.mat_lines && area.mat_lines.length > 0)
    ? area.mat_lines
    : [{ id:1, material:area.material||"", thickness_in:area.thickness_in||"", r_value:area.r_value||"", oc:area.oc||"" }];
  
  const computedSqft = (()=>{
  const raw=(area.measurements||[]).reduce((s,m)=>s+(m.sqft||0),0);
  const d=parseFloat(area.deduct_sqft)||0;
  return Math.max(0,Math.round((raw-d)*100)/100);
})();

  // Intumescent paint only applies over SPRAY FOAM (closed/open cell) -
  // if a material change leaves an area with no foam line left at all,
  // any paint_sqft that was set while it WAS foam becomes stale: it stops
  // showing in this area's own collapsed summary (which already checks
  // for foam), but it was still sitting in the saved data, silently
  // charging for paint in the cost total and appearing on the printed
  // Field Report, on an area with no foam and nothing visibly set in the
  // editor. Clearing it the moment the material changes away from foam
  // stops that stale value from ever being created again.
  function hasFoamMaterial(lines){
    return lines.some(ml=>{
      const m=(ml.material||"").toLowerCase();
      return m.includes("closed")||m.includes("open cell")||m.includes("open-cell");
    });
  }
  function setMatLines(lines){
    onChange("mat_lines", lines);
    if(!hasFoamMaterial(lines) && Number(area.paint_sqft)>0) onChange("paint_sqft","");
  }

  function updateMatLine(idx, field, value) {
    const lines = matLines.map((l,i)=> i===idx ? {...l,[field]:value} : l);
    setMatLines(lines);
    if(idx===0 && !isComboMode) onChange(field, value);
  }

  function addMatLine() {
    const last = matLines[matLines.length-1];
    const lines = [...matLines, { id:Date.now(), material:last.material||"", thickness_in:last.thickness_in||"", r_value:last.r_value||"", oc:"" }];
    setMatLines(lines);
  }

  function removeMatLine(idx) {
    if(matLines.length===1) return;
    const lines = matLines.filter((_,i)=>i!==idx);
    setMatLines(lines);
    onChange("material", lines[0].material||"");
    onChange("thickness_in", lines[0].thickness_in||"");
    onChange("r_value", lines[0].r_value||"");
    onChange("oc", lines[0].oc||"");
  }


  const firstMat = matLines[0].material;
  const isComplete = !!(area.area_type && area.sqft > 0);

  function commitMeasurement() {
    const h = parseFloat(area.mh) || 0;
    const l = parseFloat(area.ml) || 0;
    const q = parseFloat(area.mq) || 1;
    if (!h || !l) return;
    const sqft = Math.round(h * l * q * 100) / 100;
    const meas = [...(area.measurements||[]), { h, l, q, sqft }];
    const d = parseFloat(area.deduct_sqft) || 0;
    const total = Math.max(0, Math.round((meas.reduce((s,m)=>s+m.sqft,0) - d)*100)/100);
    onChange("measurements", meas);
    onChange("sqft", total);
    onChange("mh", ""); onChange("ml", ""); onChange("mq", "1");
    onCommit?.();
  }

 function calcPress(val) {
  if(val==="C") { setCalcExpr(""); setCalcError(false); return; }
  if(val==="⌫") { setCalcExpr(p=>p.slice(0,-1)); setCalcError(false); return; }
  if(val==="="){
    try {
      const safe = calcExpr.replace(/[^0-9+\-*/.()]/g,"");
      const result = Function(`"use strict";return (${safe||0})`)();
      setCalcExpr(String(Math.round(result*100)/100));
      setCalcError(false);
    } catch(e){ setCalcError(true); } // keep the typed expression as-is so nothing is lost - just flag it
    return;
  }
  setCalcExpr(p=>p+val);
  setCalcError(false);
}
function useCalcResult(field) {
  const n = parseFloat(calcExpr);
  if(!isNaN(n)) onChange(field, String(n));
  setCalcOpen(false);
  setCalcExpr("");
}

  function delMeas(i) {
    const meas = (area.measurements||[]).filter((_,j)=>j!==i);
    const d = parseFloat(area.deduct_sqft)||0;
    onChange("measurements", meas);
    onChange("sqft", Math.max(0, Math.round((meas.reduce((s,m)=>s+m.sqft,0)-d)*100)/100));
    onCommit?.();
  }

  async function saveCustomMaterial(val, idx=0) {
    if(!val) return;
    updateMatLine(idx, "material", val);
    return registerMaterial(val);
  }
  // Saves a typed-in material to the company's lists (so it is offered next time)
  // without touching any line of this card - also used by the Options section.
  async function registerMaterial(val) {
    if(!val) return;
    try {
      const {data:{user}} = await supabase.auth.getUser();
      if(!user) return;
      const {data:cd} = await getMyCompany(user.id);
      if(!cd) return;
      const {data:existing} = await supabase.from("materials").select("id").eq("company_id",cd.id).eq("name",val).maybeSingle();
      let newMat = null;
      if(!existing){
        const r = await supabase.from("materials").insert([{company_id:cd.id,name:val,unit:"board_ft",price_per_unit:0}]).select().single();
        newMat = r.data;
      }
      // the dropdown list comes from the Settings list (material_types) - add it there too
      const {data:typeRows} = await supabase.from("material_types").select("id,name,sort_order").eq("company_id",cd.id);
      if(typeRows && typeRows.length>0 && !typeRows.some(t=>(t.name||"").trim().toLowerCase()===val.toLowerCase())){
        const nextSort = Math.max(...typeRows.map(t=>Number(t.sort_order)||0))+1;
        const {error:tErr} = await supabase.from("material_types").insert([{company_id:cd.id,name:val,unit:"sqft",r_per_inch:null,sort_order:nextSort}]);
        if(tErr) console.error("add to material list:",tErr);
      }
      onMaterialAdded?.(newMat||undefined);
    } catch(e){ console.error("saveCustomMaterial error:",e); }
  }

  const liveH = parseFloat(area.mh)||0;
  const liveL = parseFloat(area.ml)||0;
  const liveQ = parseFloat(area.mq)||1;
  const livePreview = (liveH>0&&liveL>0) ? Math.round(liveH*liveL*liveQ*100)/100 : 0;
  const isComboMode = matLines.length > 1 || matLines[0].material === "__combo__";

  // ── COLLAPSED ──
  if (isComplete && !expanded) return (
  <div
    style={{ background:area.is_optional?"#fffbeb":"#f8fffe", border:`1px solid ${area.is_optional?"#fde68a":"#bbf7d0"}`, borderLeft:`3px solid ${area.is_optional?"#f59e0b":"#86efac"}`, borderRadius:7, padding:"4px 8px", marginBottom:3, opacity:0.85 }}>
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:2, gap:6 }}>
        {/* Phase toggle — always visible, no need to open the card */}
        <button
          onClick={e=>{
            e.stopPropagation();
            if(area.phase===1){
              // Clear ALL phases from the entire job — customer changed mind
              onChange("phase","__clear_all__");
            } else {
              // Set this as Phase 1 — rest auto-become Phase 2
              onChange("phase",1);
            }
          }}
          title={area.phase===1?"Tap to remove all phases (customer changed mind)":area.phase===2?"Tap to move 1st phase here":"Tap to mark as 1st phase"}
          style={{
            border:"none", borderRadius:4, padding:"2px 6px", fontSize:9, fontWeight:800,
            cursor:"pointer", flexShrink:0, whiteSpace:"nowrap",
            background: area.phase===1?"#3b82f6":area.phase===2?"#8b5cf6":"#e5e7eb",
            color: area.phase?"#fff":"#94a3b8",
          }}>
          {area.phase===1?"🔵 Ph.1 ✕":area.phase===2?"🟣 Ph.2":"◯ Ph."}
        </button>
        <span onClick={()=>{ setExpanded(true); onChange("_collapsed",false); }}
          style={{ fontSize:11, fontWeight:700, color:AC.ink, flex:1, cursor:"pointer" }}>
          {area.is_optional&&<span style={{color:"#f59e0b",marginRight:4}}>⭐</span>}
          {area.area_type||"—"}
        </span>
        <div onClick={()=>{ setExpanded(true); onChange("_collapsed",false); }}
          style={{ display:"flex", alignItems:"center", gap:6, cursor:"pointer" }}>
          <span style={{ fontSize:11, fontWeight:700, color:"#059669" }}>{fmt0(computedSqft)} ft²</span>
          {onCopy && floors.length>1 && (
            <span
              onClick={e=>{ e.stopPropagation(); setCopyTargets([]); setCopyMenuOpen(true); }}
              title="Copy this area's material/spec to another floor"
              style={{ color:"#2563eb", fontSize:13, padding:"0 2px", cursor:"pointer" }}>
              📋
            </span>
          )}
          <span style={{ color:"#059669", fontSize:14, padding:"0 2px" }}>✏️</span>
        </div>
      </div>
      <div onClick={()=>{ setExpanded(true); onChange("_collapsed",false); }} style={{cursor:"pointer"}}>
      {matLines.map((ml,i)=>(
        <div key={i} style={{ fontSize:10, color:AC.muted, lineHeight:1.6 }}>
          {[ml.material, ml.thickness_in, formatRValue(ml.r_value), ml.oc].filter(Boolean).join(" · ")}
          {i===0 && (
            <span style={{ marginLeft:6, color:AC.faint }}>
              {fmt0(computedSqft)} ft²
              {(area.measurements||[]).length>0 && <span style={{ marginLeft:4 }}>({area.measurements.map(m=>`${m.h}×${m.l}${m.q>1?`×${m.q}`:""}`).join("  ")})</span>}
              {area.deduct_sqft>0 && <span style={{color:"#ef4444"}}> −{area.deduct_sqft}</span>}
              {Number(area.paint_sqft)>0 && (()=>{
                const mls=(area.mat_lines&&area.mat_lines.length>0)?area.mat_lines:[{material:area.material||""}];
                const hasFoam=mls.some(ml=>{const m=(ml.material||"").toLowerCase();return m.includes("closed")||m.includes("open cell")||m.includes("open-cell");});
                return hasFoam?<span style={{color:"#c2410c",marginLeft:4}}>🎨 {area.paint_sqft} ft²</span>:null;
              })()}
            </span>
          )}
        </div>
      ))}
      {areaOptions.map((opt,i)=>{
        const optLines=(opt.mat_lines||[]).length>0?opt.mat_lines:[{material:opt.material||"",thickness_in:opt.thickness_in||area.thickness_in||"",r_value:opt.r_value||"",oc:opt.oc||""}];
        return (
          <div key={i} style={{fontSize:10,color:"#f97316",marginTop:2}}>
            ⚡ Option {i+1}: {optLines.map(ol=>[ol.material,ol.thickness_in,formatRValue(ol.r_value),ol.oc].filter(Boolean).join(" ")).join(" + ")}
          </div>
        );
      })}
      </div>
      {copyMenuOpen && createPortal(
        <div
          onClick={()=>setCopyMenuOpen(false)}
          style={{position:"fixed",inset:0,zIndex:9999,background:"rgba(15,23,42,0.45)",
            display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
          <div onClick={e=>e.stopPropagation()}
            style={{background:"#fff",borderRadius:12,padding:16,width:"100%",maxWidth:280,
              maxHeight:"70vh",overflowY:"auto",boxShadow:"0 12px 32px rgba(0,0,0,.25)"}}>
            <div style={{fontSize:13,fontWeight:800,color:AC.ink,marginBottom:2}}>Copy "{area.area_type}"</div>
            <div style={{fontSize:11,color:AC.muted,marginBottom:10}}>Same material, thickness &amp; R-value — just fill in measurements on the floors you pick.</div>
            {floors.filter(f=>f!==activeFloor).map(f=>(
              <label key={f} style={{display:"flex",alignItems:"center",gap:8,fontSize:13,color:AC.ink,padding:"6px 2px",cursor:"pointer",borderBottom:`1px solid ${AC.border}`}}>
                <input type="checkbox" checked={copyTargets.includes(f)}
                  onChange={()=>setCopyTargets(t=>t.includes(f)?t.filter(x=>x!==f):[...t,f])} />
                {f}
              </label>
            ))}
            <div style={{display:"flex",gap:8,marginTop:12}}>
              <button onClick={()=>setCopyMenuOpen(false)} style={{flex:1,border:`1px solid ${AC.border}`,background:"#fff",color:AC.muted,borderRadius:7,padding:"8px 0",fontSize:12,fontWeight:600,cursor:"pointer"}}>Cancel</button>
              <button
                disabled={copyTargets.length===0}
                onClick={()=>{ onCopy(copyTargets); setCopyMenuOpen(false); setCopyTargets([]); }}
                style={{flex:1,border:"none",background:copyTargets.length?"#2563eb":"#cbd5e1",color:"#fff",borderRadius:7,padding:"8px 0",fontSize:12,fontWeight:700,cursor:copyTargets.length?"pointer":"default"}}>
                Copy to {copyTargets.length||""} floor{copyTargets.length===1?"":"s"}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );

  // ── EXPANDED ──
  return (
    <div style={{ background:"#fff",
        border:"2px solid #059669",
        borderRadius:9, padding:"6px 8px", marginBottom:4,
        boxShadow:"0 4px 16px rgba(5,150,105,0.18), 0 1px 4px rgba(0,0,0,0.08)",
        position:"relative", zIndex:2 }}>

     {isComplete && (
    <div style={{ margin:"-6px -8px 8px -8px", background:"#059669", borderRadius:"7px 7px 0 0" }}>
      {/* Row 1: primary actions */}
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", padding:"8px 10px 4px", gap:5 }}>
        <button onClick={()=>{ setExpanded(false); onChange("_collapsed", true); }}
          style={{border:"none",background:"rgba(255,255,255,0.25)",color:"#fff",
            padding:"7px 18px",borderRadius:6,cursor:"pointer",fontSize:13,fontWeight:700,flex:1}}>
          ✓ Done
        </button>
        <button onClick={onDelete}
          style={{border:"none",background:"rgba(255,0,0,0.35)",color:"#fff",
            padding:"7px 14px",borderRadius:6,cursor:"pointer",fontSize:13,fontWeight:700}}>
          🗑 Delete
        </button>
      </div>
      {/* Row 2: secondary actions */}
      <div style={{ display:"flex", alignItems:"center", padding:"0 10px 8px", gap:5, flexWrap:"wrap" }}>
        <button onClick={()=>onChange("is_optional",!area.is_optional)}
          title="Mark as optional item"
          style={{border:"none",borderRadius:6,cursor:"pointer",fontSize:11,fontWeight:700,padding:"5px 10px",flex:1,
            background:area.is_optional?"#fbbf24":"rgba(255,255,255,0.2)",
            color:area.is_optional?"#78350f":"#fff"}}>
          {area.is_optional?"⭐ Optional":"☆ Optional"}
        </button>
        <button
          onClick={()=>onChange("phase", area.phase===1 ? "__clear_all__" : area.phase===2 ? null : 1)}
          title={area.phase===1?"Tap to remove all phases (customer changed mind)":"Set phase (1st before inspection, 2nd after)"}
          style={{border:"none",borderRadius:6,cursor:"pointer",fontSize:11,fontWeight:800,padding:"5px 10px",flex:1,
            background:area.phase===1?"#3b82f6":area.phase===2?"#8b5cf6":"rgba(255,255,255,0.2)",
            color:"#fff"}}>
          {area.phase===1?"🔵 Ph.1":area.phase===2?"🟣 Ph.2":"◯ Phase"}
        </button>
        {onMove && floors && floors.length>1 && (
          movingTo
            ? <select autoFocus
                style={{height:30,borderRadius:6,border:"none",background:"#1d4ed8",color:"#fff",padding:"0 6px",fontSize:11,fontWeight:700,cursor:"pointer",flex:1}}
                onChange={e=>{ if(e.target.value){ onMove(e.target.value); setMovingTo(false); } }}
                onBlur={()=>setMovingTo(false)}>
                <option value="">Move to…</option>
                {floors.filter(f=>f!==activeFloor).map(f=>(
                  <option key={f} value={f}>{f}</option>
                ))}
              </select>
            : <button onClick={()=>setMovingTo(true)}
                title="Move this area to another floor"
                style={{border:"none",background:"rgba(255,255,255,0.2)",color:"#fff",
                  padding:"5px 10px",borderRadius:6,cursor:"pointer",fontSize:11,fontWeight:700,flex:1}}>
                ↗ Move
              </button>
        )}
      </div>
    </div>
    )}

      {/* area type */}
      <div style={{ display:"flex", gap:4, marginBottom:2, alignItems:"center", borderBottom:`1px solid ${AC.border}`, paddingBottom:3 }}>
        <select className="area-select" style={{...GS, flex:1}}
          value={area._show_custom_area ? "__other__" : (area.area_type||"")}
          onChange={e=>{
            if(e.target.value==="__other__"){ onChange("area_type",""); onChange("_show_custom_area",true); }
            else { onChange("area_type",e.target.value); onChange("_show_custom_area",false); }
          }}>
          <option value="">Area type</option>
          {(baseAreaTypes||AREA_TYPES).map(a=><option key={a}>{a}</option>)}
          <option value="__other__">✏️ Other (custom)</option>
        </select>
        {!isComplete && (
        <button onClick={onDelete} style={{ border:"none", background:"none", color:AC.faint, cursor:"pointer", fontSize:16, padding:"0 2px", lineHeight:1, flexShrink:0 }}>✕</button>
      )}
      </div>
      {(area._show_custom_area || (area.area_type && !(baseAreaTypes||AREA_TYPES).includes(area.area_type))) && (
        <input placeholder="Type area name… (saved for reuse)" style={{...XS, width:"100%", marginBottom:3}}
          value={area.area_type||""}
          onChange={e=>onChange("area_type",e.target.value)}
          onBlur={e=>{ if(e.target.value.trim()) onSaveCustomAreaType?.(e.target.value.trim()); }} />
      )}

      {/* MATERIAL — single */}
      {!isComboMode && (
        <div style={{marginBottom:4}}>
          <div style={{ display:"flex", gap:4, marginBottom:2, borderBottom:`1px solid ${AC.border}`, paddingBottom:3 }}>
            <select className="area-select" style={{...GS, flex:1.7}}
              value={matLines[0].material==="__custom_mat__"?"__custom_mat__":(matLines[0].material||"")}
              onChange={e=>{
                const val=e.target.value;
                if(val==="__combo__"){
                  setMatLines([{id:1,material:"",thickness_in:"",r_value:"",oc:""},{id:2,material:"",thickness_in:"",r_value:"",oc:""}]);
                  onChange("material","__combo__");
                } else if(val==="__custom_mat__"){
                  setMatLines([{id:1,material:"__custom_mat__",thickness_in:matLines[0].thickness_in||"",r_value:matLines[0].r_value||"",oc:matLines[0].oc||""}]);
                  onChange("material","__custom_mat__"); onChange("custom_material","");
                } else {
                  setMatLines([{id:1,material:val,thickness_in:matLines[0].thickness_in||"",r_value:matLines[0].r_value||"",oc:matLines[0].oc||""}]);
                  onChange("material",val);
                }
              }}>
              <option value="">Material</option>
              {(matTypesLive&&matTypesLive.length>0?matTypesLive:materials).map(m=><option key={m.id||m.name}>{m.name}</option>)}
              <option value="__combo__">⚡ Combo</option>
              <option value="__custom_mat__">✏️ Other</option>
            </select>
            <select className="area-select" style={{...GS, flex:"0 0 62px"}}
              value={area._custom_thick?"__other__":(matLines[0].thickness_in||"")}
              onChange={e=>{
                if(e.target.value==="__other__"){ updateMatLine(0,"thickness_in",""); onChange("_custom_thick",true); }
                else { updateMatLine(0,"thickness_in",e.target.value); onChange("_custom_thick",false); }
              }}>
              <option value="">Thick</option>
              {effectiveThickOpts.map(t=><option key={t}>{t}</option>)}
              <option value="__other__">✏️</option>
            </select>
          </div>
          {matLines[0].material==="__custom_mat__" && (
            <input autoFocus placeholder="Type material name, press Enter…"
              style={{...XS,width:"100%",marginBottom:3,border:"2px solid #059669",borderRadius:6,padding:"0 8px",height:34,fontSize:13}}
              value={area.custom_material||""}
              onChange={e=>onChange("custom_material",e.target.value)}
              onBlur={()=>{ const v=(area.custom_material||"").trim(); if(v) saveCustomMaterial(v); }}
              onKeyDown={e=>{ if(e.key==="Enter"){ const v=(area.custom_material||"").trim(); if(v) saveCustomMaterial(v); e.target.blur(); }}} />
          )}
          {area._custom_thick && (
            <input placeholder="Thickness e.g. 3in" style={{...XS,width:"100%",marginBottom:3}}
              value={matLines[0].thickness_in||""} onChange={e=>updateMatLine(0,"thickness_in",e.target.value)}
              onBlur={e=>{ const v=e.target.value.trim(); if(v) onSaveCustomThickOpt?.(v); }} />
          )}
        </div>
      )}

      {/* MATERIAL — combo */}
      {isComboMode && (
        <div style={{background:"#f0f9ff",border:"1px solid #bae6fd",borderRadius:8,padding:"8px 10px",marginBottom:4,marginTop:2}}>
          <div style={{fontSize:10,fontWeight:700,color:"#0369a1",marginBottom:6,textTransform:"uppercase",letterSpacing:0.4,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <span>⚡ Combo</span>
            {(()=>{
              const totalR = matLines.reduce((sum,ml)=>{
                const r = parseInt((ml.r_value||"").replace(/\D/g,""))||0;
                return sum+r;
              },0);
              return totalR>0 ? <span style={{color:"#059669",fontWeight:800}}>Total R{totalR}</span> : null;
            })()}
            <button onClick={()=>{ setMatLines([{id:1,material:"",thickness_in:"",r_value:"",oc:""}]); onChange("material",""); }}
              style={{border:"none",background:"none",color:"#94a3b8",cursor:"pointer",fontSize:11,marginLeft:8,padding:0}}>× remove combo</button>
          </div>
          {matLines.map((ml,idx)=>(
            <div key={ml.id||idx} style={{marginBottom:8,paddingBottom:8,borderBottom:idx<matLines.length-1?`1px solid #e0f2fe`:"none"}}>
              <div style={{display:"flex",gap:4,marginBottom:4,alignItems:"center"}}>
                <select style={{...XS,flex:1}} value={ml.material==="__custom__"?"__custom__":(ml.material||"")}
                  onChange={e=>{
                    console.log("Material onChange fired, idx:",idx,"value:",e.target.value);
                    if(e.target.value==="__custom__") updateMatLine(idx,"material","__custom__");
                    else updateMatLine(idx,"material",e.target.value);
                  }}>
                  <option value="">Material {idx+1}</option>
                  {(matTypesLive&&matTypesLive.length>0?matTypesLive:materials).map(m=><option key={m.id||m.name}>{m.name}</option>)}
                  <option value="__custom__">✏️ Other</option>
                </select>
                {ml.material==="__custom__" && (
                  <input placeholder="Type material…" style={{...XS,flex:1}}
                    value={ml.custom_material||""}
                    onChange={e=>updateMatLine(idx,"custom_material",e.target.value)}
                    onBlur={()=>{ const v=(ml.custom_material||"").trim(); if(v) saveCustomMaterial(v,idx); }}
                    onKeyDown={e=>{ if(e.key==="Enter"){ const v=(ml.custom_material||"").trim(); if(v){ saveCustomMaterial(v,idx); e.target.blur(); } }}} />
                )}
                {matLines.length>2 && <button onClick={()=>removeMatLine(idx)} style={{border:"none",background:"none",color:AC.faint,cursor:"pointer",fontSize:14,padding:"0 2px",lineHeight:1,flexShrink:0}}>✕</button>}
              </div>
              <div style={{display:"flex",gap:4,marginBottom:2,flexWrap:"wrap"}}>
                <select style={{...XS,flex:1}}
                  value={(ml._custom_thick || (ml.thickness_in && !effectiveThickOpts.includes(ml.thickness_in)))?"__other__":(ml.thickness_in||"")}
                 onChange={e=>{
                    if(e.target.value==="__other__"){
                      const lines = matLines.map((l,i)=> i===idx ? {...l,_custom_thick:true} : l);
                      onChange("mat_lines", lines);
                    } else {
                      const lines = matLines.map((l,i)=> i===idx ? {...l,thickness_in:e.target.value,_custom_thick:false} : l);
                      onChange("mat_lines", lines);
                    }
                  }}>
                  <option value="">Thick</option>{effectiveThickOpts.map(t=><option key={t}>{t}</option>)}
                  <option value="__other__">✏️ Other</option>
                </select>
                <select style={{...XS,flex:1}}
                  value={(ml._custom_rval || (ml.r_value && !effectiveRVals.includes(ml.r_value)))?"__other__":(ml.r_value||"")}
                  onChange={e=>{
                    if(e.target.value==="__other__"){
                      const lines = matLines.map((l,i)=> i===idx ? {...l,_custom_rval:true} : l);
                      onChange("mat_lines", lines);
                    } else {
                      const lines = matLines.map((l,i)=> i===idx ? {...l,r_value:e.target.value,_custom_rval:false} : l);
                      onChange("mat_lines", lines);
                    }
                  }}>
                  <option value="">R-Val</option>{effectiveRVals.map(r=><option key={r}>{r}</option>)}
                  <option value="__other__">✏️ Other</option>
                </select>
                <OtherSelect style={{...XS,flex:1}} value={ml.oc||""} placeholder="Spacing"
                  options={OC_OPTS} onChange={v=>updateMatLine(idx,"oc",v)} />
              </div>
              {(ml._custom_thick || (ml.thickness_in && !effectiveThickOpts.includes(ml.thickness_in))) && (
              <input placeholder="Custom thickness e.g. 3in" style={{...XS,width:"100%",marginBottom:2}}
                value={ml.thickness_in||""} onChange={e=>updateMatLine(idx,"thickness_in",e.target.value)}
                onBlur={e=>{ const v=e.target.value.trim(); if(v) onSaveCustomThickOpt?.(v); }} />
            )}
             {(ml._custom_rval || (ml.r_value && !effectiveRVals.includes(ml.r_value))) && (
                <input placeholder="Custom R-Val e.g. R-22" style={{...XS,width:"100%",marginBottom:2}}
                  value={ml.r_value||""} onChange={e=>updateMatLine(idx,"r_value",e.target.value)}
                  onBlur={e=>{ const v=e.target.value.trim(); if(v) onSaveCustomRVal?.(v); }} />
              )}
            </div>
          ))}
          <button onClick={addMatLine} style={{width:"100%",padding:"7px",borderRadius:6,border:"1px dashed #7dd3fc",background:"none",color:"#0369a1",cursor:"pointer",fontSize:11,fontWeight:600,height:"auto"}}>+ Add material to combo</button>
        </div>
      )}

      {/* OPTIONS */}
      <div style={{marginBottom:6}}>
        {areaOptions.map((opt,oi)=>{
          const isOptCombo=opt.material==="__combo__"||(opt.mat_lines||[]).length>1;
          const optLines=(opt.mat_lines||[]).length>0?opt.mat_lines:[{id:1,material:opt.material||"",thickness_in:opt.thickness_in||matLines[0].thickness_in||"",r_value:opt.r_value||matLines[0].r_value||"",oc:""}];
          function updateOpt(field,val){const opts=[...areaOptions];opts[oi]={...opts[oi],[field]:val};onChange("options",opts);}
          function updateOptLine(li,field,val){const opts=[...areaOptions];const lines=[...optLines];lines[li]={...lines[li],[field]:val};opts[oi]={...opts[oi],mat_lines:lines,material:lines[0].material||"__combo__"};onChange("options",opts);}
          return (
            <div key={oi} style={{background:"#fff7ed",border:"1px solid #fed7aa",borderRadius:6,padding:"6px 8px",marginBottom:4}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
                <span style={{fontSize:10,fontWeight:700,color:"#92400e"}}>⚡ Option {oi+1}</span>
                <div style={{display:"flex",gap:4,alignItems:"center"}}>
                  <button onClick={()=>saveOptionsOnly()} style={{border:"1px solid #f97316",background:"#fff7ed",color:"#f97316",cursor:"pointer",fontSize:9,padding:"2px 5px",borderRadius:4,fontWeight:700}}>💾 Save</button>
                  <button onClick={()=>onChange("options",areaOptions.filter((_,j)=>j!==oi))} style={{border:"none",background:"none",color:AC.faint,cursor:"pointer",fontSize:12,padding:0}}>✕</button>
                </div>
              </div>
              {/* Option label and crew note */}
              <AutoGrowText placeholder="Option label (e.g. Spray roofline instead of exterior wall)"
                value={opt.label||""} onChange={v=>updateOpt("label",v)}
                style={{...XS,width:"100%",fontSize:11,marginBottom:4,fontWeight:600}}/>
              <AutoGrowText placeholder="📝 Crew note (optional — e.g. use 2lb foam, access from attic)"
                value={opt.note||""} onChange={v=>updateOpt("note",v)}
                style={{...XS,width:"100%",fontSize:11,marginBottom:4,color:"#64748b"}}/>
              {!isOptCombo?(
                <div style={{display:"flex",gap:4,marginBottom:4}}>
                  <OtherSelect style={{...XS,flex:3}} value={opt.material||""} placeholder="Material"
                    options={(matTypesLive&&matTypesLive.length>0?matTypesLive:materials).map(m=>m.name)} extra={[{value:"__combo__",label:"⚡ Combo"}]}
                    onSaveNew={registerMaterial}
                    onChange={v=>{
                      if(v==="__combo__"){
                        const opts=[...areaOptions];
                        opts[oi]={...opts[oi],material:"__combo__",mat_lines:[
                          {id:1,material:"",thickness_in:matLines[0].thickness_in||"",r_value:matLines[0].r_value||"",oc:""},
                          {id:2,material:"",thickness_in:matLines[0].thickness_in||"",r_value:matLines[0].r_value||"",oc:""}
                        ]};
                        onChange("options",opts);
                      } else { updateOpt("material",v); }
                    }} />
                  <OtherSelect style={{...XS,flex:1}} value={opt.thickness_in||matLines[0].thickness_in||""} placeholder="Thick"
                    options={effectiveThickOpts} onSaveNew={onSaveCustomThickOpt} onChange={v=>updateOpt("thickness_in",v)} />
                  <OtherSelect style={{...XS,flex:1}} value={opt.r_value||matLines[0].r_value||""} placeholder="R-Val"
                    options={effectiveRVals} onSaveNew={onSaveCustomRVal} onChange={v=>updateOpt("r_value",v)} />
                </div>
              ):(
                <div style={{background:"#fff7ed",borderRadius:6,padding:"6px 8px",marginBottom:4}}>
                  <div style={{fontSize:9,fontWeight:700,color:"#92400e",marginBottom:6,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                    <span>⚡ Combo</span>
                    {(()=>{
                      const optTotalR = optLines.reduce((sum,ol)=>{
                        const r = parseInt((ol.r_value||"").replace(/\D/g,""))||0;
                        return sum+r;
                      },0);
                      return optTotalR>0 ? <span style={{color:"#059669",fontWeight:800}}>Total R{optTotalR}</span> : null;
                    })()}
                    <button onClick={()=>{updateOpt("mat_lines",[{id:1,material:"",thickness_in:matLines[0].thickness_in||"",r_value:matLines[0].r_value||"",oc:""}]);updateOpt("material","");}} style={{border:"none",background:"none",color:"#94a3b8",cursor:"pointer",fontSize:10,padding:0}}>× remove combo</button>
                  </div>
                  {optLines.map((ol,li)=>(
                    <div key={li} style={{marginBottom:6,paddingBottom:6,borderBottom:li<optLines.length-1?"1px dashed #fde68a":"none"}}>
                      <div style={{display:"flex",gap:4,marginBottom:3,alignItems:"center"}}>
                        <OtherSelect style={{...XS,flex:1}} value={ol.material||""} placeholder={`Material ${li+1}`}
                          options={(matTypesLive&&matTypesLive.length>0?matTypesLive:materials).map(m=>m.name)} onSaveNew={registerMaterial} onChange={v=>updateOptLine(li,"material",v)} />
                        {optLines.length>2&&<button onClick={()=>{const lines=optLines.filter((_,j)=>j!==li);const opts=[...areaOptions];opts[oi]={...opts[oi],mat_lines:lines};onChange("options",opts);}} style={{border:"none",background:"none",color:AC.faint,cursor:"pointer",fontSize:13,padding:0}}>✕</button>}
                      </div>
                      <div style={{display:"flex",gap:4}}>
                        <OtherSelect style={{...XS,flex:1}} value={ol.thickness_in||""} placeholder="Thick"
                          options={effectiveThickOpts} onSaveNew={onSaveCustomThickOpt} onChange={v=>updateOptLine(li,"thickness_in",v)} />
                        <OtherSelect style={{...XS,flex:1}} value={ol.r_value||""} placeholder="R-Val"
                          options={effectiveRVals} onSaveNew={onSaveCustomRVal} onChange={v=>updateOptLine(li,"r_value",v)} />
                        <OtherSelect style={{...XS,flex:1}} value={ol.oc||""} placeholder="OC"
                          options={OC_OPTS} onChange={v=>updateOptLine(li,"oc",v)} />
                      </div>
                    </div>
                  ))}
                  <button onClick={()=>{const lines=[...optLines,{id:Date.now(),material:"",thickness_in:matLines[0].thickness_in||"",r_value:matLines[0].r_value||"",oc:""}];const opts=[...areaOptions];opts[oi]={...opts[oi],mat_lines:lines};onChange("options",opts);}} style={{width:"100%",padding:"5px",borderRadius:5,border:"1px dashed #fde68a",background:"none",color:"#92400e",cursor:"pointer",fontSize:10,fontWeight:600,height:"auto"}}>+ Add material to combo</button>
                </div>
              )}

            </div>
          );
        })}
        {areaOptions.length<3&&(
          <button onClick={()=>{const opts=[...areaOptions];opts.push({material:"",thickness_in:matLines[0].thickness_in||"",r_value:matLines[0].r_value||"",mat_lines:[],label:"",note:"",extra_amount:""});onChange("options",opts);}}
            style={{width:"100%",padding:"5px",borderRadius:6,border:"1px dashed #fed7aa",background:"#fff7ed",color:"#92400e",cursor:"pointer",fontSize:11,fontWeight:600,marginBottom:4,height:"auto"}}>
            + Add Option
          </button>
        )}
      </div>

      {/* measurements */}
      <div style={{ borderTop:`1px solid ${AC.border}`, paddingTop:4, marginTop:2, position:"relative" }}>
  {calcOpen && (
    <div style={{position:"absolute",bottom:"100%",left:0,right:0,zIndex:50,
        background:"#fff",border:`2px solid ${AC.ink}`,borderRadius:10,
        padding:8,boxShadow:"0 -4px 16px rgba(0,0,0,.2)",marginBottom:4}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
        <span style={{fontSize:10,fontWeight:700,color:AC.muted}}>🧮 Calculator</span>
        <button onClick={()=>{setCalcOpen(false);setCalcExpr("");}}
          style={{border:"none",background:"none",color:AC.faint,fontSize:16,cursor:"pointer",padding:0}}>✕</button>
      </div>
      {calcError && <div style={{color:"#dc2626",fontSize:10,fontWeight:600,marginBottom:2}}>⚠️ Not a valid expression — check for a trailing +, ×, etc. and fix it below, nothing was lost</div>}
      <input readOnly value={calcExpr||"0"}
        style={{...XS,width:"100%",marginBottom:6,textAlign:"right",fontSize:18,fontWeight:700,height:36}} />
      <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:4,marginBottom:6}}>
        {["7","8","9","÷","4","5","6","×","1","2","3","−","C","0",".","+"].map(k=>(
          <button key={k} onClick={()=>calcPress(k==="÷"?"/":k==="×"?"*":k==="−"?"-":k)}
            style={{height:32,borderRadius:6,border:`1px solid ${AC.border}`,background:"#f8fafc",
              fontSize:14,fontWeight:600,cursor:"pointer",color:AC.ink}}>{k}</button>
        ))}
      </div>
      <div style={{display:"flex",gap:4,marginBottom:6}}>
        <button onClick={()=>calcPress("⌫")} style={{flex:1,height:32,borderRadius:6,border:`1px solid ${AC.border}`,background:"#f8fafc",fontSize:13,fontWeight:600,cursor:"pointer"}}>⌫</button>
        <button onClick={()=>calcPress("=")} style={{flex:1,height:32,borderRadius:6,border:"none",background:AC.ink,color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer"}}>=</button>
      </div>
      <div style={{display:"flex",gap:4}}>
        <button onClick={()=>useCalcResult("mh")} style={{flex:1,height:30,borderRadius:6,border:"none",background:"#059669",color:"#fff",fontSize:11,fontWeight:700,cursor:"pointer"}}>→ Use as H</button>
        <button onClick={()=>useCalcResult("ml")} style={{flex:1,height:30,borderRadius:6,border:"none",background:"#059669",color:"#fff",fontSize:11,fontWeight:700,cursor:"pointer"}}>→ Use as L</button>
      </div>
    </div>
  )}
  <div style={{ display:"flex", gap:3, alignItems:"center", marginBottom:4 }}>
    <button onClick={()=>setCalcOpen(p=>!p)} type="button"
      style={{border:`1px solid ${AC.border}`,background:calcOpen?AC.ink:"#f8fafc",
        color:calcOpen?"#fff":AC.muted,borderRadius:5,width:28,height:30,
        cursor:"pointer",fontSize:14,flexShrink:0,padding:0}}>🧮</button>
         {isComboMode ? (
              (()=>{
                const totalR = matLines.reduce((sum,ml)=>{
                  const r = parseInt((ml.r_value||"").replace(/\D/g,""))||0;
                  return sum+r;
                },0);
                return (
                  <div style={{...GS, flex:"0 0 60px", display:"flex",alignItems:"center",justifyContent:"center",
                      background:"#f0fdf4",borderRadius:5,fontWeight:800,color:"#059669",fontSize:12,cursor:"default"}}>
                    {totalR>0?`R-${totalR}`:"R-Val"}
                  </div>
                );
              })()
            ) : (
              <>
                <select className="area-select" style={{...GS, flex:"0 0 60px"}}
                  value={area._custom_rval?"__other__":(matLines[0].r_value||"")}
                  onChange={e=>{
                    if(e.target.value==="__other__"){ updateMatLine(0,"r_value",""); onChange("_custom_rval",true); }
                    else { updateMatLine(0,"r_value",e.target.value); onChange("_custom_rval",false); }
                  }}>
                  <option value="">R-Val</option>
                  {effectiveRVals.map(r=><option key={r}>{r}</option>)}
                  <option value="__other__">✏️</option>
                </select>
               {area._custom_rval && (
                <input placeholder="e.g. R-22" style={{...XS, width:70}}
                  value={matLines[0].r_value||""} onChange={e=>updateMatLine(0,"r_value",e.target.value)}
                  onBlur={e=>{ const v=e.target.value.trim(); if(v) onSaveCustomRVal?.(v); }} />
              )}
              </>
            )}
          <input placeholder="1" inputMode="decimal" value={area.mq||""}
            onChange={e=>onChange("mq",e.target.value)}
            onBlur={commitMeasurement} onKeyDown={e=>e.key==="Enter"&&commitMeasurement()}
            className="area-mq-input" style={{...AI,...noArrow,width:36,padding:"0 3px",textAlign:"center",height:30,fontSize:13}} />
          <span style={{fontSize:11,color:AC.faint}}>×</span>
          <input placeholder="H" inputMode="decimal" value={area.mh||""}
            onChange={e=>onChange("mh",e.target.value)}
            onBlur={commitMeasurement} onKeyDown={e=>e.key==="Enter"&&commitMeasurement()}
            className="area-hl-input" style={{...AI,...noArrow,flex:1,padding:"0 4px",textAlign:"center",height:30,fontSize:13}} />
          <span style={{fontSize:11,color:AC.faint}}>×</span>
          <input placeholder="L" inputMode="decimal" value={area.ml||""}
            onChange={e=>onChange("ml",e.target.value)}
            onBlur={commitMeasurement} onKeyDown={e=>e.key==="Enter"&&commitMeasurement()}
            className="area-hl-input" style={{...AI,...noArrow,flex:1,padding:"0 4px",textAlign:"center",height:30,fontSize:13}} />
          <span style={{fontSize:11,fontWeight:700,color:livePreview>0?AC.green:AC.ink,whiteSpace:"nowrap"}}>
            {livePreview>0?`${fmt0(livePreview)}→`:""}{fmt0(computedSqft)}ft²
          </span>
        </div>
        {(area.measurements||[]).length>0 && (
          <div style={{ display:"flex", flexWrap:"wrap", gap:3, marginBottom:4 }}>
            {area.measurements.map((m,i)=>(
              <span key={i} style={{ display:"inline-flex", alignItems:"center", gap:2,
                  background:isComplete?"#dcfce7":AC.chip, borderRadius:4, padding:"2px 6px", fontSize:10, color:AC.muted }}>
                <span
                  onClick={()=>onChange("paint_sqft", String(Math.round(((parseFloat(area.paint_sqft)||0)+m.sqft)*100)/100))}
                  title="Tap to add this measurement's sqft to Intumescent paint below"
                  style={{cursor:"pointer"}}>
                  {m.h}×{m.l}{m.q>1?`×${m.q}`:""}&nbsp;<b style={{color:AC.ink}}>{fmt0(m.sqft)}</b>
                </span>
                <button onClick={e=>{e.stopPropagation();delMeas(i);}} style={{border:"none",background:"none",cursor:"pointer",color:AC.faint,fontSize:11,padding:0,lineHeight:1}}>✕</button>
              </span>
            ))}
          </div>
        )}
        <div style={{ display:"flex", alignItems:"center", gap:6 }}>
          <span style={{fontSize:10,color:AC.faint,whiteSpace:"nowrap"}}>− deduct</span>
          <input placeholder="ft²" inputMode="decimal" value={area.deduct_sqft||""}
            onChange={e=>{
              const d=parseFloat(e.target.value)||0;
              onChange("deduct_sqft",e.target.value);
              const raw=(area.measurements||[]).reduce((s,m)=>s+m.sqft,0);
              onChange("sqft",Math.max(0,Math.round((raw-d)*100)/100));
            }}
            className="area-deduct" style={{...AI,...noArrow,width:70,padding:"0 6px",height:30,fontSize:12}} />
        </div>

        {/* Intumescent paint — shown only for spray foam (open/closed cell) when
            the foam isn't covered for fire rating and needs painting.
            In combo mode, area.material is '__combo__' so we check mat_lines. */}
        {(()=>{
          const allMats = isComboMode
            ? matLines.map(ml=>(ml.material||"").toLowerCase())
            : [(area.material||"").toLowerCase()];
          const isSprayFoam = allMats.some(m=>m.includes("closed")||m.includes("open cell")||m.includes("open-cell"));
          if(!isSprayFoam) return null;
          return (
            <div style={{display:"flex",alignItems:"center",gap:6,marginTop:4,
                background:"#fff7ed",border:"1px solid #fed7aa",borderRadius:6,padding:"4px 8px"}}>
              <span style={{fontSize:10,color:"#c2410c",whiteSpace:"nowrap",fontWeight:600}}>🎨 Intumescent paint</span>
              <input type="number" placeholder="0" inputMode="decimal" value={area.paint_sqft||""}
                onChange={e=>onChange("paint_sqft",e.target.value)}
                title="Type a number directly, or tap the green measurement chips above to add them in"
                style={{...AI,...noArrow,width:70,padding:"0 6px",height:26,fontSize:12}} />
              <span style={{fontSize:10,color:"#c2410c"}}>ft²</span>
              {Number(area.paint_sqft)>0 && (
                <button onClick={()=>onChange("paint_sqft","")} title="Clear"
                  style={{border:"none",background:"none",color:"#c2410c",cursor:"pointer",fontSize:11,padding:0}}>↺</button>
              )}
            </div>
          );
        })()}

        {/* Per-area note - shown in the estimate panel, office print, and
            office email under this area, for anything the crew or office
            needs to know that doesn't fit into the material/measurement
            fields (e.g. "access from attic only", "customer wants extra
            care around recessed lights"). */}
        <div style={{marginTop:4}}>
          <AutoGrowText placeholder="📝 Note for this area (optional) — shows on panel, print & email"
            value={area.note||""} onChange={v=>onChange("note",v)}
            style={{...AI,width:"100%",fontSize:11,color:"#92400e",background:"#fffbeb",borderColor:"#fde68a"}} />
        </div>
      </div>
    </div>
  );
}

// ── EstimatePanel ─────────────────────────────────────────────────────────────

// ── Windows editor ──
// Wraps one field and shows its name above it while the cursor is in it, so
// the compact fields (which only have a short placeholder) are always
// identifiable when you're typing. Floats over the card, so nothing shifts.
function FocusLabel({ text, style, className, children }) {
  const [on, setOn] = useState(false);
  return (
    <div className={className} style={{position:"relative",...style}}
      onFocus={()=>setOn(true)} onBlur={()=>setOn(false)}>
      {on && (
        <span style={{position:"absolute",top:-13,left:2,fontSize:9,fontWeight:700,color:"#059669",
          textTransform:"uppercase",letterSpacing:0.3,whiteSpace:"nowrap",pointerEvents:"none",zIndex:5}}>
          {text}
        </span>
      )}
      {children}
    </div>
  );
}

function WindowsEditor({ windows, onChange, onCommit, floorOptions, unitLabel }) {
  // Learns the building's facing the first time a Side (Front/Right/Rear/Left)
  // and Orientation (N/NE/E/etc) are paired together on any window, then
  // auto-fills Orientation on every subsequent window the moment a Side is
  // picked. Stored as "what orientation is Front", everything else derives
  // from the 90°-per-side rotation in SIDE_OFFSET.
  const [frontIndex, setFrontIndex] = useState(()=>{
    const learned = windows.find(w=>w.elevation && SIDE_OFFSET[w.elevation]!==undefined && w.orientation);
    if(!learned) return null;
    const oi = ORIENTATIONS.indexOf(learned.orientation);
    if(oi<0) return null;
    return (oi - SIDE_OFFSET[learned.elevation] + 8) % 8;
  });

  // Tracks which window was just added so we can focus its first field the
  // moment it renders - added at the TOP of the list (see add()), so without
  // this the person would have to scroll up and click in themselves for
  // every single window, which defeats the point of adding it up top.
  const pendingFocusId = useRef(null);
  useEffect(()=>{
    if(pendingFocusId.current){
      const el = document.querySelector(`[data-window-first="${pendingFocusId.current}"]`);
      if(el) el.focus();
      pendingFocusId.current = null;
    }
  },[windows]);

  function add(){
    const first = windows[0];
    const newWin = first ? {
      ...first,
      id:uid(),
      label:`Window ${windows.length+1}`,
    } : {
      id:uid(), label:`Window ${windows.length+1}`, orientation:"N", elevation:"", floor:"", qty:"1",
      width:"", height:"",
      u_factor:"", shgc:"",
      top_to_overhang:"", bottom_to_overhang:"", overhang_depth:"",
    };
    pendingFocusId.current = newWin.id;
    onChange([newWin, ...windows]);
    if(onCommit) onCommit();
  }
  function upd(idx,f,v){
    onChange(windows.map((w,i)=>{
      if(i!==idx) return w;
      const updated = {...w,[f]:v};
      // auto-calc bottom-to-overhang = top-to-overhang + window height,
      // whenever either of those two changes and both have a value
      if(f==="top_to_overhang" || f==="height"){
        if(updated.top_to_overhang!=="" && updated.height!==""){
          const top = parseFloat(updated.top_to_overhang)||0;
          const h   = parseFloat(updated.height)||0;
          updated.bottom_to_overhang = String(Math.round((top+h)*100)/100);
        }
      }
      return updated;
    }));
  }
  function rem(idx){ onChange(windows.filter((_,i)=>i!==idx)); if(onCommit) onCommit(); }
  // selects commit immediately on change (no separate blur needed);
  // text/number inputs autosave on blur, same pattern as areas/floors
  function updAndCommit(idx,f,v){ upd(idx,f,v); if(onCommit) onCommit(); }

  // Picking a Side: if we already know the building's facing, auto-fill
  // this window's Orientation from it. Always still editable afterward.
  // Both fields are written in ONE state update — calling upd() twice in a
  // row here would have each computed from the same stale 'windows' closure,
  // so the second call's array would silently overwrite the first's change.
  function pickSide(idx, side){
    let newOrientation = null;
    if(frontIndex!==null && SIDE_OFFSET[side]!==undefined){
      const oi = (frontIndex + SIDE_OFFSET[side]) % 8;
      newOrientation = ORIENTATIONS[oi];
    }
    onChange(windows.map((w,i)=>{
      if(i!==idx) return w;
      return newOrientation ? {...w, elevation:side, orientation:newOrientation} : {...w, elevation:side};
    }));
    if(onCommit) onCommit();
  }

  // Manually picking an Orientation while a Side is set teaches/corrects
  // the building's facing for every window going forward.
  function pickOrientation(idx, orientation, currentSide){
    onChange(windows.map((w,i)=> i===idx ? {...w, orientation} : w));
    if(currentSide && SIDE_OFFSET[currentSide]!==undefined){
      const oi = ORIENTATIONS.indexOf(orientation);
      if(oi>=0) setFrontIndex((oi - SIDE_OFFSET[currentSide] + 8) % 8);
    }
    if(onCommit) onCommit();
  }

  const oI = { ...I, height:26, fontSize:11, textAlign:"right" };
  const oLbl = { fontSize:8, color:C.faint, fontWeight:700, textTransform:"uppercase", marginBottom:2 };
  const noSpin = { className:"no-spinner" };

  return (
    <div style={CARD}>
      <style>{`
        .no-spinner::-webkit-outer-spin-button,
        .no-spinner::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
        .no-spinner { -moz-appearance: textfield; }
        /* Computer screens only - phone layout is untouched. */
        @media (min-width: 700px) {
          .wf-row1 { flex-wrap: nowrap !important; gap: 6px !important; }
          .wf-floor { width: 64px !important; }
          .wf-side { width: 78px !important; }
          .wf-orient { width: 64px !important; }
          .wf-num { width: 58px !important; }
          .wf-qty { width: 46px !important; }
          .wf-del { margin-left: auto !important; }
          .wf-row1 select { padding-left: 4px !important; padding-right: 0 !important; }
        }
      `}</style>
      <div style={{fontSize:11,fontWeight:700,color:C.faint,textTransform:"uppercase",letterSpacing:0.4,marginBottom:10}}>Windows</div>
      <button onClick={add} style={{...Btn,width:"100%",justifyContent:"center",marginBottom:10}}>+ Add Window{unitLabel?` (${unitLabel})`:""}</button>
      <datalist id="window-floor-options">
        {(floorOptions||[]).map(fl=><option key={fl} value={fl} />)}
      </datalist>
      {windows.map((w,idx)=>(
        <div key={w.id} style={{border:"2px solid #0f172a",borderRadius:8,padding:"8px 10px",marginBottom:8}}>

          {/* Row 1: Floor, Side, Orientation, U-Factor, SHGC, Qty, Del.
              Phone: unchanged. Computer (wide screens): roomier fields so the
              Side / Orientation text is not cut off, Del pinned to the far right. */}
          <div className="wf-row1" style={{display:"flex",gap:5,marginTop:12,marginBottom:6,alignItems:"center",flexWrap:"wrap"}}>
            <FocusLabel text="Floor / level" className="wf-floor" style={{width:60,flexShrink:0}}>
              <input data-window-first={w.id} list="window-floor-options" value={w.floor||""} onChange={e=>updAndCommit(idx,"floor",e.target.value)}
                title="Which floor/level this window is on — type any name, or pick a suggestion"
                placeholder="Floor…" style={{...I,width:"100%",height:28,fontSize:11}} />
            </FocusLabel>
            <FocusLabel text="Side" className="wf-side" style={{width:58,flexShrink:0}}>
              <select value={w.elevation||""} onChange={e=>pickSide(idx,e.target.value)}
                title="Building side / elevation — picking this fills in Orientation automatically once the building's facing is known"
                style={{...I,width:"100%",height:28,fontSize:11}}>
                <option value="">Side…</option>
                <option value="Front">Front</option>
                <option value="Right">Right</option>
                <option value="Left">Left</option>
                <option value="Rear">Rear</option>
              </select>
            </FocusLabel>
            <FocusLabel text="Orientation" className="wf-orient" style={{width:60,flexShrink:0}}>
              <select value={w.orientation} onChange={e=>pickOrientation(idx,e.target.value,w.elevation)}
                title="Compass orientation (for Ekotrope)"
                style={{...I,width:"100%",height:28,fontSize:12}}>
                {ORIENTATIONS.map(o=><option key={o} value={o}>{o}</option>)}
              </select>
            </FocusLabel>
            <FocusLabel text="U-Factor" className="wf-num" style={{width:54,flexShrink:0}}>
              <input {...noSpin} type="number" step="0.01" value={w.u_factor||""} onChange={e=>upd(idx,"u_factor",e.target.value)} onBlur={onCommit}
                placeholder="U-Fac" title="U-Factor" style={{...I,height:30,fontSize:12,textAlign:"center",width:"100%"}} />
            </FocusLabel>
            <FocusLabel text="SHGC" className="wf-num" style={{width:54,flexShrink:0}}>
              <input {...noSpin} type="number" step="0.01" value={w.shgc||""} onChange={e=>upd(idx,"shgc",e.target.value)} onBlur={onCommit}
                placeholder="SHGC" title="SHGC" style={{...I,height:30,fontSize:12,textAlign:"center",width:"100%"}} />
            </FocusLabel>
            <FocusLabel text="Quantity" className="wf-qty" style={{width:34,flexShrink:0}}>
              <input {...noSpin} type="number" value={w.qty||""} onChange={e=>upd(idx,"qty",e.target.value)} onBlur={onCommit}
                placeholder="Qty" title="Quantity — how many identical windows"
                style={{...I,height:28,fontSize:12,textAlign:"center",width:"100%"}} />
            </FocusLabel>
            <button className="wf-del" onClick={()=>{ if(window.confirm(`Delete ${w.label||"this window"}? This can't be undone.`)) rem(idx); }}
              style={{border:"1px solid #dc2626",background:"#fee2e2",color:"#dc2626",cursor:"pointer",fontSize:11,fontWeight:700,flexShrink:0,borderRadius:6,padding:"0 10px",height:28}}>
              Del
            </button>
          </div>

          {/* Row 2: Label, Width, Height together — Width/Height keep their labels since
              the auto bottom-to-overhang calc depends on Height being entered correctly */}
          <div style={{display:"flex",gap:6,marginBottom:8,alignItems:"flex-end"}}>
            <FocusLabel text="Window name" style={{flex:"2 1 0",minWidth:0}}>
              <input value={w.label} onChange={e=>upd(idx,"label",e.target.value)} onBlur={onCommit} placeholder="e.g. Living room"
                style={{...I,width:"100%",height:32,fontSize:12,minWidth:0}} />
            </FocusLabel>
            <div style={{flex:"1 1 0",minWidth:0}}>
              <div style={lbl}>Width (ft)</div>
              <input {...noSpin} type="number" value={w.width} onChange={e=>upd(idx,"width",e.target.value)} onBlur={onCommit}
                style={{...I,height:32,fontSize:12,textAlign:"right",width:"100%"}} />
            </div>
            <div style={{flex:"1 1 0",minWidth:0}}>
              <div style={lbl}>Height (ft)</div>
              <input {...noSpin} type="number" value={w.height} onChange={e=>upd(idx,"height",e.target.value)} onBlur={onCommit}
                style={{...I,height:32,fontSize:12,textAlign:"right",width:"100%"}} />
            </div>
          </div>

          <div style={{fontSize:9,color:C.faint,fontWeight:700,textTransform:"uppercase",marginBottom:4}}>Overhang shading (for Ekotrope)</div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:5}}>
            <div>
              <div style={oLbl}>Overhang depth</div>
              <input {...noSpin} type="number" value={w.overhang_depth} onChange={e=>upd(idx,"overhang_depth",e.target.value)} onBlur={onCommit} style={oI} />
            </div>
            <div>
              <div style={oLbl}>Top→overhang</div>
              <input {...noSpin} type="number" value={w.top_to_overhang} onChange={e=>upd(idx,"top_to_overhang",e.target.value)} onBlur={onCommit} style={oI} />
            </div>
            <div>
              <div style={{...oLbl,color:"#059669"}}>Bottom→overhang ⚡auto</div>
              <input {...noSpin} type="number" value={w.bottom_to_overhang} onChange={e=>upd(idx,"bottom_to_overhang",e.target.value)} onBlur={onCommit}
                style={{...oI,background:"#f0fdf4",borderColor:"#86efac"}} />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// ══════════════════════════════════════════════
export default function HersFieldMeasurements() {
  const { company } = useAuth();
  const offersBoardPlaster = company?.offers_board_plaster === true;
  const navigate   = useNavigate();
  const { invoiceId, estimateId } = useParams();
  const mode = estimateId ? "estimate" : "invoice";
  const [searchParams] = useSearchParams();
  // Multifamily support: which unit this page is measuring. Empty string
  // means "the only unit" - existing single-unit jobs work exactly as
  // before with no visible change.
  const unitLabel = searchParams.get("unit") || "";

  // Shares the SAME Settings-driven lists as the Insulation trade (not a
  // separate HERS-only copy). Area type/thickness/R-value describe the same
  // physical thing whether you're quoting it or measuring it for an energy
  // model - keeping them in sync means data typed on either side is
  // immediately available on the other, which matters a lot when
  // transferring info between the two trades.
  const [dbAreaTypes, setDbAreaTypes] = useState([]);
  const [dbThickOpts, setDbThickOpts] = useState([]);
  const [dbRVals, setDbRVals] = useState([]);
  const [deleteConfirmInfo, setDeleteConfirmInfo] = useState(null); // {floor, idx, area}
  useEffect(()=>{
    if(!company?.id) return;
    (async()=>{
      const { data:listRows } = await supabase.from("cost_settings").select("*")
        .eq("company_id", company.id)
        .in("period",["list_area_type","list_thick_opt","list_r_val"])
        .order("sort_order");
      if(listRows?.length){
        setDbAreaTypes(listRows.filter(r=>r.period==="list_area_type").map(r=>r.name));
        setDbThickOpts(listRows.filter(r=>r.period==="list_thick_opt").map(r=>r.name));
        setDbRVals(listRows.filter(r=>r.period==="list_r_val").map(r=>r.name));
      }
    })();
  },[company?.id]);
  const effectiveAreaTypes = dbAreaTypes.length ? dbAreaTypes : AREA_TYPES;
  const effectiveThickOpts = dbThickOpts.length ? dbThickOpts : THICK_OPTS;
  const effectiveRVals     = dbRVals.length ? dbRVals : R_VALS;


  const [loading, setLoading]     = useState(true);
  const [saving, setSaving]       = useState(false);
  const [saved, setSaved]         = useState(false);
  const [skipNote, setSkipNote]   = useState(null);
  const [autoSaveTick, setAutoSaveTick] = useState(0);
  const [importing, setImporting] = useState(false);
  const [pushing, setPushing]     = useState(false);
  // Real synchronous lock for pushToInsulation/pushToBoardPlaster - unlike
  // the `pushing` state above (which only disables the button once React
  // re-renders), this is set the instant the function starts, closing the
  // same race window that caused the Insulation estimate's duplicated
  // areas: pushToInsulation reads "does this area already exist?" then
  // decides insert-vs-update, and two overlapping calls (a fast double
  // tap on a field phone, or two push attempts close together) could
  // otherwise both see "doesn't exist yet" and both insert, creating a
  // duplicate area row in the SAME areas table that had that bug.
  const pushLockRef = useRef(false);
  const importLockRef = useRef(false); // same reasoning as pushLockRef, for importFromInsulation

  const [invoice, setInvoice]   = useState(null);
  const [customer, setCustomer] = useState(null);
  // Edit the client's own info (name, phone, email, company) right from the job
  const [editingCust, setEditingCust] = useState(false);
  const [custForm, setCustForm] = useState({name:"",phone:"",email:"",company_name:""});
  const [custSaving, setCustSaving] = useState(false);
  function openEditCust(){
    setCustForm({name:customer?.name||"",phone:customer?.phone||"",email:customer?.email||"",company_name:customer?.company_name||""});
    setEditingCust(true);
  }
  async function saveEditCust(){
    if(!custForm.name.trim()){ alert("Name is required."); return; }
    if(!customer?.id){ alert("This job has no client record to edit."); return; }
    setCustSaving(true);
    const payload = {name:custForm.name.trim(),phone:custForm.phone.trim(),email:custForm.email.trim(),company_name:custForm.company_name.trim()};
    const { error } = await supabase.from("customers").update(payload).eq("id",customer.id);
    setCustSaving(false);
    if(error){ alert("Could not save client changes: "+(error.message||JSON.stringify(error))); return; }
    setCustomer(prev=>({...prev,...payload}));
    setEditingCust(false);
  }

  // CFA/Volume floors (width × length × height)
  const [cfaFloors, setCfaFloors] = useState([]);
  // Measurement floors (same structure as insulation estimate)
  const [floors, setFloors]         = useState([...DEFAULT_FLOORS]);
  const [activeFloor, setActiveFloor] = useState(DEFAULT_FLOORS[0]);
  const [addingFloor, setAddingFloor] = useState(false);
  const [newFloorName, setNewFloorName] = useState("");
  // areas keyed by floor name: { "Attic": [{...}], "1st": [{...}], ... }
  const [areas, setAreas] = useState({});

  const [windows, setWindows]   = useState([]);
  const [bedrooms, setBedrooms] = useState("0");
  const [notes, setNotes]       = useState("");
  const [materials, setMaterials] = useState([]);
  const [matTypes, setMatTypes] = useState([]);   // the Settings material list (same one the Insulation estimate uses)
  const dropdownMaterials = matTypes.length>0 ? matTypes : materials;
  const [section, setSection]   = useState("overview"); // overview | measurements | windows

  // Remembers which section/floor was open so navigating away (Office,
  // Drawings, another app) and back doesn't dump you back on Overview with
  // everything collapsed - same fix already made for the Insulation
  // estimate page, applied here too.
  function getUIKey(){
    const id = estimateId || invoiceId;
    return id ? `ui_state_hersfm_${id}${unitLabel?"_"+unitLabel:""}` : null;
  }
  function loadUIState(){
    const key = getUIKey();
    if(!key) return null;
    try{ const r = localStorage.getItem(key); return r?JSON.parse(r):null; }catch(e){ return null; }
  }
  function saveUIState(patch){
    const key = getUIKey();
    if(!key) return;
    try{
      const cur = loadUIState()||{};
      localStorage.setItem(key, JSON.stringify({...cur,...patch}));
    }catch(e){}
  }

  const [photos, setPhotos]             = useState([]);
  const [docs, setDocs]                 = useState([]);
  const [uploading, setUploading]       = useState(false);
  const [uploadingDoc, setUploadingDoc] = useState(false);

  // Local safety-net key: if a save gets cut off (app backgrounded/closed
  // right after an edit, before the network request finishes), this lets
  // us detect and retry it next time the page loads, instead of the change
  // silently vanishing.
  function backupKey(){ return `hers_fm_backup_${mode}_${estimateId||invoiceId}_${unitLabel}`; }
  const [unitLabels, setUnitLabels] = useState([]); // multifamily: ordered array of real unit identifiers, e.g. ["1A","1B"]
  const [duplicating, setDuplicating] = useState(false);

  const loadData = useCallback(async()=>{
    let context = null;
    if(mode==="estimate"){
      const { data:e } = await supabase.from("hers_estimates").select("*").eq("id",estimateId).maybeSingle();
      if(!e){ setLoading(false); return; }
      context = { id:null, customer_id:e.customer_id, address:e.address, company_id:e.company_id };
      const uc = Number(e.unit_count)||1;
      // Lowering the unit count back to 1 keeps the old unit names stored (so no
      // data is orphaned), but a 1-unit job is a single-family job: ignore them,
      // otherwise the job still behaves like a multi-unit one.
      setUnitLabels(uc>1 ? (e.unit_labels || Array.from({length:uc},(_,i)=>`Unit ${i+1}`)) : []);
    } else {
      const { data:i } = await supabase.from("hers_invoices").select("*").eq("id",invoiceId).maybeSingle();
      if(!i){ setLoading(false); return; }
      context = i;
    }
    setInvoice(context);

    if(context.customer_id){
      const { data:cust } = await supabase.from("customers").select("id,name,phone,email,company_name").eq("id",context.customer_id).maybeSingle();
      if(cust) setCustomer(cust);
    }

    const fmQuery = mode==="estimate"
      ? supabase.from("hers_field_measurements").select("*").eq("hers_estimate_id",estimateId).eq("unit_label",unitLabel)
      : supabase.from("hers_field_measurements").select("*").eq("hers_invoice_id",invoiceId).eq("unit_label",unitLabel);
    const { data:fm } = await fmQuery.maybeSingle();
    hersLog(`Page loaded (unit: ${unitLabel||"(single)"}, server data: ${fm?"found":"none yet"})`);

    // Recover from a local backup if it's newer than what made it to the
    // server - means a previous save got cut off (app closed/backgrounded
    // right after an edit, before the request finished).
    let recovered = null;
    try {
      const raw = localStorage.getItem(backupKey());
      if(raw){
        const backup = JSON.parse(raw);
        if(!fm || new Date(backup.updated_at) > new Date(fm.updated_at||0)){
          recovered = backup;
          hersLog(`⚠️ Recovered a local backup newer than the server - a previous save had not completed. Retrying save automatically.`);
        } else {
          localStorage.removeItem(backupKey()); // backup is stale, server already has it
        }
      }
    } catch(e){}
    const fmToUse = recovered || fm;

    // Always start from a clean slate before populating - otherwise
    // switching to a unit with less/no data leaves the PREVIOUS unit's
    // floors/windows/bedrooms/notes sitting in memory instead of clearing.
    const emptyAreas = {};
    DEFAULT_FLOORS.forEach(f=>{ emptyAreas[f]=[]; });
    setFloors([...DEFAULT_FLOORS]);
    setActiveFloor(DEFAULT_FLOORS[0]);
    setAreas(emptyAreas);
    setCfaFloors([]);
    setBedrooms("0");
    setWindows([]);
    setNotes("");

    if(fmToUse){
      setCfaFloors(parseArr(fmToUse.floors).map(withId));
      setBedrooms(String(fmToUse.bedrooms||0));
      setWindows(parseArr(fmToUse.windows).map(withId));
      setNotes(fmToUse.notes||"");

      // Load floor-structured measurement data from areas column
      const savedAreas = parseArr(fmToUse.areas);
      const savedUIState = loadUIState();
      // Detect v2 format: array of {floor_name, areas: [...]}
      if(savedAreas.length && savedAreas[0]?.floor_name){
        const floorNames = savedAreas.map(f=>f.floor_name);
        setFloors(floorNames);
        const restoredFloor = (savedUIState?.activeFloor && floorNames.includes(savedUIState.activeFloor))
          ? savedUIState.activeFloor : floorNames[0];
        setActiveFloor(restoredFloor);
        const newAreas = {};
        savedAreas.forEach(f=>{
          newAreas[f.floor_name] = (f.areas||[]).map(a=>({...withId(a),mh:"",ml:"",mq:"1",_collapsed:!!(a.area_type&&a.sqft>0)}));
        });
        setAreas(newAreas);
      } else if(savedAreas.length){
        // Flat legacy format — put all in Attic for migration
        const legacyAreas = savedAreas.map(a=>({...withId(a),mh:"",ml:"",mq:"1"}));
        setAreas({"Attic":legacyAreas});
      }
      if(savedUIState?.section) setSection(savedUIState.section);
    }

    const photoFilter = mode==="invoice"
      ? supabase.from("job_photos").select("*").eq("hers_invoice_id",invoiceId)
      : supabase.from("job_photos").select("*").eq("hers_estimate_id",estimateId);
    const { data:phData } = await photoFilter.is("doc_type",null).order("created_at",{ascending:false});
    setPhotos(phData||[]);
    const docFilter = mode==="invoice"
      ? supabase.from("job_photos").select("*").eq("hers_invoice_id",invoiceId)
      : supabase.from("job_photos").select("*").eq("hers_estimate_id",estimateId);
    const { data:docData } = await docFilter.eq("doc_type","document").order("created_at",{ascending:false});
    setDocs(docData||[]);
    setLoading(false);
    // A previous save never made it to the server - retry it now that we're
    // back online, instead of leaving the recovered data only in memory.
    // Goes through the same autoSaveTick mechanism as every other edit
    // (not a direct save() call) since loadData is memoized and would
    // otherwise close over stale, mount-time state.
    if(recovered) setTimeout(()=>setAutoSaveTick(t=>t+1),300);
  },[invoiceId, estimateId, mode, unitLabel]);

  useEffect(()=>{ loadData(); },[loadData]);

  // Auto-save in the background whenever a measurement chip is added
  // (triggered via AreaRow's onCommit), so a completed measurement
  // shows up on the Ekotrope Report right away without needing to
  // tap the top Save button.
  useEffect(()=>{
    if(autoSaveTick>0) save();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[autoSaveTick]);
  function loadMaterials(){
    supabase.from("materials").select("*").then(({data})=>{ if(data) setMaterials(data); });
    supabase.auth.getUser().then(async({data:{user}})=>{
      if(!user) return;
      const {data:cd}=await getMyCompany(user.id);
      if(!cd) return;
      supabase.from("material_types").select("*").eq("company_id",cd.id).order("sort_order")
        .then(({data})=>{ if(data) setMatTypes(data); });
    });
  }
  useEffect(()=>{ loadMaterials(); },[]);

  // Area helpers
  function addArea(floor){
    const newArea = {id:uid(),area_type:"",customLabel:"",measurements:[],sqft:0,mh:"",ml:"",mq:"1",material:"",thickness_in:"",r_value:"",oc:"",note:"",deduct_sqft:"",options:[]};
    setAreas(p=>({...p,[floor]:[...((p[floor])||[]),newArea]}));
  }
  function updateArea(floor,idx,field,val){
    setAreas(prev=>{
      const upd=[...(prev[floor]||[])];
      const existing=upd[idx]||{};
      upd[idx]={...existing,[field]:val};
      if(field!=="options") upd[idx].options=existing.options||[];
      // Same as insulation: picking an area type fills in the material,
      // thickness, R-value, spacing and combo from the last area of that type.
      if(field==="area_type" && val){
        const match=Object.values(prev).flat().reverse().find(a=>a!==existing && a.area_type===val && a.material && a.material!=="__custom_mat__");
        if(match) upd[idx]={...upd[idx],material:match.material,thickness_in:match.thickness_in,r_value:match.r_value,oc:match.oc,
          mat_lines:match.mat_lines?match.mat_lines.map(ml=>({...ml})):undefined,options:(match.options||[]).map(o=>({...o}))};
      }
      // Phase logic (same as insulation)
      if(field==="phase"){
        if(val==="__clear_all__"){
          const cleared={};
          Object.keys(prev).forEach(f=>{ cleared[f]=(prev[f]||[]).map(a=>({...a,phase:null})); });
          return cleared;
        }
        if(val===1){
          const next={...prev,[floor]:upd};
          Object.keys(next).forEach(f=>{
            next[f]=(next[f]||[]).map((a,i)=>(f===floor&&i===idx)?a:(a.phase?a:{...a,phase:2}));
          });
          return next;
        }
      }
      return {...prev,[floor]:upd};
    });
  }
  function deleteArea(floor,idx){
    const area = areas[floor]?.[idx];
    // Same protection as the Insulation estimate: an empty/unstarted area
    // deletes instantly, but one with real measurements gets an in-app
    // confirmation dialog first (not window.confirm - unreliable on mobile).
    const hasData = area && (Number(area.sqft)>0 || (area.measurements||[]).length>0);
    if(hasData){
      setDeleteConfirmInfo({floor, idx, area});
      return;
    }
    setAreas(p=>({...p,[floor]:(p[floor]||[]).filter((_,i)=>i!==idx)}));
  }
  function confirmDeleteArea(){
    if(!deleteConfirmInfo) return;
    const {floor, idx} = deleteConfirmInfo;
    setAreas(p=>({...p,[floor]:(p[floor]||[]).filter((_,i)=>i!==idx)}));
    setDeleteConfirmInfo(null);
  }

  function moveArea(fromFloor, idx, toFloor){
    if(fromFloor===toFloor) return;
    setAreas(prev=>{
      const area = prev[fromFloor]?.[idx];
      if(!area) return prev;
      return {
        ...prev,
        [fromFloor]: prev[fromFloor].filter((_,i)=>i!==idx),
        [toFloor]: [...(prev[toFloor]||[]), area],
      };
    });
  }

  // Duplicates an area's material/thickness/R-value/combo to other floors,
  // clearing only the measurements - same feature as Insulation's. areas
  // here are a JSON blob (not a relational table that gets deleted and
  // reinserted on save), so the client-generated id stays stable across
  // saves - safe to just give the copy a fresh id.
  function copyAreaToFloors(fromFloor, idx, toFloors){
    if(!toFloors || toFloors.length===0) return;
    setAreas(prev=>{
      const source = prev[fromFloor]?.[idx];
      if(!source) return prev;
      const next = {...prev};
      toFloors.forEach(toFloor=>{
        const copy = {
          ...source,
          id: uid(),
          measurements: [],
          sqft: 0,
          mh: "", ml: "", mq: "1",
          deduct_sqft: "",
          paint_sqft: "",
          note: "",
          options: [],
          price_override: "", // per-area, not part of the spec
          is_optional: false, // "customer choice" status is per-area
          phase: null,        // phase/scheduling is per-area
          _collapsed: false,
        };
        next[toFloor] = [...(next[toFloor]||[]), copy];
      });
      return next;
    });
  }

  // Custom area type/thickness/R-value "Other" entries save into the SAME
  // shared Settings lists the Insulation estimate uses (list_area_type,
  // list_thick_opt, list_r_val) - so anything typed here shows up on the
  // Insulation side too, and vice versa.
  async function saveCustomAreaType(name){
    if(!name||dbAreaTypes.includes(name)) return;
    const base = dbAreaTypes.length?dbAreaTypes:AREA_TYPES;
    setDbAreaTypes([...base,name]);
    try{
      if(!company?.id) return;
      await supabase.from("cost_settings").insert([{ company_id:company.id, category:"Lists", name, period:"list_area_type", amount:0, sort_order:base.length }]);
    }catch(e){}
  }
  async function saveCustomThickOpt(name){
    if(!name||dbThickOpts.includes(name)) return;
    const base = dbThickOpts.length?dbThickOpts:THICK_OPTS;
    setDbThickOpts([...base,name]);
    try{
      if(!company?.id) return;
      await supabase.from("cost_settings").insert([{ company_id:company.id, category:"Lists", name, period:"list_thick_opt", amount:0, sort_order:base.length }]);
    }catch(e){}
  }
  async function saveCustomRVal(name){
    if(!name||dbRVals.includes(name)) return;
    const base = dbRVals.length?dbRVals:R_VALS;
    setDbRVals([...base,name]);
    try{
      if(!company?.id) return;
      await supabase.from("cost_settings").insert([{ company_id:company.id, category:"Lists", name, period:"list_r_val", amount:0, sort_order:base.length }]);
    }catch(e){}
  }
  function addFloor(){
    const name = newFloorName.trim();
    if(!name||floors.includes(name)) return;
    setFloors(p=>[...p,name]);
    setAreas(p=>({...p,[name]:[]}));
    setActiveFloor(name);
    setAddingFloor(false);
    setNewFloorName("");
  }
  function deleteFloor(floor){
    const areaCount = (areas[floor]||[]).filter(a=>a.area_type).length;
    if(areaCount>0){
      alert(`Can't delete "${floor}" - it still has ${areaCount} area${areaCount===1?"":"s"} on it. Delete the areas on this floor first, then delete the floor.`);
      return;
    }
    if(!window.confirm(`Delete the empty "${floor}" floor?`)) return;
    setFloors(p=>p.filter(f=>f!==floor));
    setAreas(p=>{ const next={...p}; delete next[floor]; return next; });
    if(activeFloor===floor){
      const remaining = floors.filter(f=>f!==floor);
      if(remaining.length) setActiveFloor(remaining[0]);
    }
  }

  const currentAreas = areas[activeFloor]||[];
  const totalSqft = Object.values(areas).flat().reduce((s,a)=>s+(a.sqft||0),0);

  async function save(){
    if(saving) return;
    hersLog(`Save requested (unit: ${unitLabel||"(single)"})`);
    setSaving(true);
    try {
      // Save everything exactly as entered, including half-finished
      // rows — nothing should ever be silently lost just because a
      // measurement or window isn't finished yet. Filtering blank
      // entries out of the printed Ekotrope Report happens on that
      // page instead, not here.
      const areasV2 = floors.map(f=>({
        floor_name: f,
        areas: (areas[f]||[]).map(a=>{
          // Everything on the card is saved (deduct, note, spacing, options,
          // optional, phase, paint, combo lines) - only the temporary
          // on-screen state is left out.
          const { mh, ml, mq, _expanded, _collapsed, _custom_thick, _custom_rval, _show_custom_area, custom_material, price_override, ...rest } = a;
          return {
            ...rest,
            id:a.id, area_type:a.area_type||"", customLabel:a.customLabel||"",
            measurements:(a.measurements||[]).map(m=>({h:m.h,l:m.l,q:m.q||1,sqft:m.sqft})),
            sqft:a.sqft||0,
            mat_lines: (a.mat_lines||[{material:a.material||"",thickness_in:a.thickness_in||"",r_value:a.r_value||""}])
              .map(ml=>({id:ml.id, material:ml.material||"",thickness_in:ml.thickness_in||"",r_value:ml.r_value||"",oc:ml.oc||""})),
            material:a.material||"", thickness_in:a.thickness_in||"", r_value:a.r_value||"",
          };
        }),
      }));

      const payload = {
        company_id: invoice.company_id,
        floors: cfaFloors.map(f=>({id:f.id,label:f.label||"",width:Number(f.width)||0,length:Number(f.length)||0,height:Number(f.height)||0,cfaInclude:f.cfaInclude!==false})),
        areas: areasV2,
        roof_segments:[], wall_segments:[], rim_joist_segments:[],
        bedrooms: Number(bedrooms)||0,
        windows: windows.map(w=>({id:w.id,label:w.label||"",orientation:w.orientation||"N",elevation:w.elevation||"",floor:w.floor||"",qty:Number(w.qty)||1,width:Number(w.width)||0,height:Number(w.height)||0,u_factor:w.u_factor!==""?Number(w.u_factor):null,shgc:w.shgc!==""?Number(w.shgc):null,top_to_overhang:w.top_to_overhang!==""?Number(w.top_to_overhang):null,bottom_to_overhang:w.bottom_to_overhang!==""?Number(w.bottom_to_overhang):null,overhang_depth:w.overhang_depth!==""?Number(w.overhang_depth):null})),
        notes,
        updated_at: new Date().toISOString(),
      };

      // Write to local storage FIRST, synchronously, before the network
      // request - so if the app gets closed/backgrounded before the
      // request finishes, this change is recoverable next time the page
      // loads instead of silently reverting.
      try { localStorage.setItem(backupKey(), JSON.stringify(payload)); } catch(e){}

      payload.unit_label = unitLabel;
      if(mode==="estimate"){
        payload.hers_estimate_id = estimateId;
        const { error } = await supabase.from("hers_field_measurements").upsert(payload,{onConflict:"hers_estimate_id,unit_label"});
        if(error) throw error;
      } else {
        payload.hers_invoice_id = invoiceId;
        const { error } = await supabase.from("hers_field_measurements").upsert(payload,{onConflict:"hers_invoice_id,unit_label"});
        if(error) throw error;
      }
      try { localStorage.removeItem(backupKey()); } catch(e){} // made it to the server - backup no longer needed
      hersLog(`✅ Save completed successfully (unit: ${unitLabel||"(single)"})`);

      const incompleteAreas = floors.reduce((s,f)=>s+(areas[f]||[]).filter(a=>!(a.area_type&&a.sqft>0)).length,0);
      const incompleteWindows = windows.filter(w=>!(Number(w.width)>0&&Number(w.height)>0&&w.top_to_overhang!=="")).length;
      setSkipNote(
        (incompleteAreas>0||incompleteWindows>0)
          ? `Saved (${incompleteAreas>0?`${incompleteAreas} area${incompleteAreas!==1?"s":""}`:""}${incompleteAreas>0&&incompleteWindows>0?" & ":""}${incompleteWindows>0?`${incompleteWindows} window${incompleteWindows!==1?"s":""}`:""} still incomplete — won't show on Ekotrope Report yet)`
          : null
      );
      setSaved(true); setTimeout(()=>{ setSaved(false); setSkipNote(null); },3500);
    } catch(err){ hersLog(`❌ SAVE FAILED: ${err.message||JSON.stringify(err)}`); alert("Error saving: "+(err.message||JSON.stringify(err))); }
    setSaving(false);
  }

  // ── Import from insulation ──
  async function importFromInsulation(){
    if(!invoice?.customer_id||!invoice?.company_id) return;
    if(importLockRef.current) return;
    if(!window.confirm("Import from the insulation project for this customer?")) return;
    if(importLockRef.current) return;
    importLockRef.current = true;
    setImporting(true);
    try {
      const { data:projs } = await supabase.from("projects").select("id,name,address").eq("lead_id",invoice.customer_id).order("created_at",{ascending:false}).limit(5);
      if(!projs?.length){ alert("No insulation project found."); importLockRef.current=false; setImporting(false); return; }
      const proj = projs.find(p=>(p.address||"").toLowerCase().includes((invoice.address||"").split(",")[0].toLowerCase()))||projs[0];
      const { data:projFloors } = await supabase.from("floors").select("*").eq("project_id",proj.id).order("order_index");
      const { data:projAreas  } = await supabase.from("areas").select("*").eq("project_id",proj.id).order("order_index");
      const areaIds = (projAreas||[]).map(a=>a.id);
      let segs = [];
      if(areaIds.length){ const { data:s } = await supabase.from("segments").select("*").in("area_id",areaIds); segs=s||[]; }
      const floorMap = {};
      (projFloors||[]).forEach(f=>{ floorMap[f.id]=f.name; });
      const newFloorSet = new Set(floors);
      const newAreas = {...areas};
      (projAreas||[]).forEach(a=>{
        if(!a.area_type) return;
        const floorName = floorMap[a.floor_id]||"Other";
        if(!newFloorSet.has(floorName)){ newFloorSet.add(floorName); newAreas[floorName]=[]; }
        const areaSegs = segs.filter(s=>s.area_id===a.id);
        const meas = areaSegs.length
          ? areaSegs.map(s=>{ const h=Number(s.height)||0, l=Number(s.length)||0, q=Number(s.qty)||1;
              return {h,l,q,sqft:(s.sqft!=null&&s.sqft!=="")?Number(s.sqft):Math.round(h*l*q*100)/100}; })
          : parseArr(a.measurements).map(m=>({...m}));
        const sqft = meas.reduce((s,m)=>s+(m.sqft||0),0)||a.sqft||0;
        newAreas[floorName].push({id:uid(),area_type:a.area_type,customLabel:"",measurements:meas,sqft,mh:"",ml:"",mq:"1",material:a.material||"",thickness_in:a.thickness_in||"",r_value:a.r_value||""});
      });
      const newFloorArr = [...newFloorSet];
      setFloors(newFloorArr);
      setAreas(newAreas);
      setActiveFloor(newFloorArr[0]);
      alert(`✅ Imported from "${proj.name||proj.address}" — including materials and R-values.`);
    } catch(err){ alert("Import error: "+(err.message||JSON.stringify(err))); }
    importLockRef.current = false;
    setImporting(false);
  }

  // ── Send the insulation measurements to the office ──
  // Same text the Insulation estimate's Office button builds: address first,
  // customer, then the scope (grouped, top floor first, roof line first on each
  // floor), the customer-choice options and the sub-options. Only insulation
  // measurements - nothing else from the HERS job. Multi-unit jobs are sent as
  // one building.
  async function collectInsulationAreas(){
    if(!(mode==="estimate" && unitLabels.length>1)) return areas;
    const rows = await Promise.all(unitLabels.map(ul=> ul===unitLabel
      ? Promise.resolve({data:null, mem:true})
      : supabase.from("hers_field_measurements").select("areas").eq("hers_estimate_id",estimateId).eq("unit_label",ul).maybeSingle()));
    const combined = {};
    rows.forEach(({data:fm, mem})=>{
      let byFloor = {};
      if(mem){ byFloor = areas; }
      else {
        const saved = Array.isArray(fm?.areas) ? fm.areas : (typeof fm?.areas==="string" ? JSON.parse(fm.areas||"[]") : []);
        if(saved.length && saved[0]?.floor_name){ saved.forEach(f=>{ byFloor[f.floor_name] = (f.areas||[]); }); }
        else { byFloor["Other"] = saved; }
      }
      Object.entries(byFloor).forEach(([fn,fa])=>{ (combined[fn]=combined[fn]||[]).push(...(fa||[])); });
    });
    return combined;
  }

  async function sendToOffice(how){
    try{
      const src = await collectInsulationAreas();
      const done = Object.entries(src).flatMap(([floor,list])=>(list||[]).filter(a=>a&&a.area_type&&Number(a.sqft)>0).map(a=>({...a,floor})));
      if(!done.length){ alert("No completed insulation areas to send yet."); return; }
      const prio = t=>{ t=(t||"").toLowerCase(); return t.includes("roof")?0:t.includes("exterior")?1:t.includes("concrete")?2:t.includes("demising")?3:t.includes("interior")?4:t.includes("garage")?5:t.includes("basement")?6:7; };
      const topFloor = g=>[...g.floors].sort(compareFloors)[0]||"";
      const cmp = (a,b)=>compareFloors(topFloor(a),topFloor(b)) || ((a.floors.length>1?1:0)-(b.floors.length>1?1:0)) || (prio(a.area_type)-prio(b.area_type));
      const num = n=>Number(n||0).toLocaleString("en-US",{maximumFractionDigits:2});
      const hasFoam = mls=>mls.some(ml=>{ const m=(ml.material||"").toLowerCase(); return m.includes("closed")||m.includes("open cell")||m.includes("open-cell"); });
      const specOf = mls=>{
        const specs = mls.map(ml=>[ml.material,formatRValue(ml.r_value)].filter(Boolean).join(" ")).filter(Boolean);
        const thick = mls[0]?.thickness_in||"";
        return mls.length>1 ? [thick,"Combo:",specs.join(" + ")].filter(Boolean).join(" ") : [thick,specs[0]].filter(Boolean).join(" ");
      };
      function group(list){
        const gm = {};
        list.forEach(a=>{
          const mls = insLines(a);
          const key = (a.area_type||"")+"||||"+mls.map(l=>`${l.material}|${l.thickness_in}|${l.r_value}`).join("~");
          if(!gm[key]) gm[key] = { area_type:a.area_type, mls, floors:[], sqft:0, deduct:0, paint:0, segs:[], notes:[] };
          const g = gm[key];
          if(!g.floors.includes(a.floor)) g.floors.push(a.floor);
          g.sqft += Number(a.sqft)||0;
          g.deduct += Number(a.deduct_sqft)||0;
          if(hasFoam(mls)) g.paint += Number(a.paint_sqft)||0;
          g.segs.push(...(a.measurements||[]));
          const t = [...new Set([(a.note||"").trim(),(a.optional_note||"").trim()].filter(Boolean))].join(" — ");
          if(t && !g.notes.includes(t)) g.notes.push(t);
        });
        return Object.values(gm).sort(cmp);
      }
      function areaLines(g, prefix){
        const floorLabel = [...g.floors].sort(compareFloors).join(", ");
        const meas = g.segs.map(m=>`${m.h}x${m.l}${(m.q||1)>1?`x${m.q}`:""}`).join("  ");
        const out = [`${prefix}${floorLabel?floorLabel+": ":""}${g.area_type} ${specOf(g.mls)} - ${num(g.sqft)}ft²${g.deduct>0?` (−${num(g.deduct)}ft² deducted)`:""}`];
        if(meas) out.push(`  ${meas}`);
        if(g.paint>0) out.push(`  🎨 Intumescent paint: ${num(g.paint)} ft²`);
        g.notes.forEach(t=>out.push(`  📝 ${t}`));
        return out;
      }
      const lines = [];
      const pushBlank = ()=>{ if(lines.length && lines[lines.length-1]!=="") lines.push(""); };
      lines.push(`${invoice?.address||""}`);
      lines.push("");
      lines.push("CUSTOMER");
      lines.push(`${customer?.name||""}`);
      if(customer?.phone) lines.push(`${customer.phone}`);
      if(customer?.company_name) lines.push(`${customer.company_name}`);
      if(customer?.email) lines.push(`${customer.email}`);
      lines.push("");
      lines.push("SCOPE OF WORK");
      group(done.filter(a=>!a.is_optional)).forEach(g=>{ lines.push(...areaLines(g,"")); lines.push(""); });
      const opts = group(done.filter(a=>a.is_optional));
      if(opts.length){
        pushBlank();
        lines.push("OPTIONS (CUSTOMER CHOICE)");
        opts.forEach(g=>lines.push(...areaLines(g,"- ")));
      }
      // sub-options ("+ Add Option" alternatives on an area)
      const subMap = {};
      done.forEach(a=>{
        let list = a.options;
        try{ list = Array.isArray(list)?list:(typeof list==="string"?JSON.parse(list||"[]"):[]); }catch(e){ list=[]; }
        (list||[]).filter(o=>o && (o.material||o.label)).forEach(o=>{
          const mls = (o.mat_lines||[]).length>0 ? o.mat_lines : [{material:o.material||"",thickness_in:o.thickness_in||a.thickness_in||"",r_value:o.r_value||a.r_value||""}];
          const key = (o.label||"")+"||||"+a.area_type+"||||"+mls.map(l=>`${l.material}|${l.thickness_in}|${l.r_value}`).join("~")+"||||"+(o.note||"");
          if(!subMap[key]) subMap[key] = { label:o.label, area_type:a.area_type, mls, note:o.note, sqft:0, floors:[] };
          subMap[key].sqft += Number(a.sqft)||0;
          if(!subMap[key].floors.includes(a.floor)) subMap[key].floors.push(a.floor);
        });
      });
      const subs = Object.values(subMap).sort(cmp);
      if(subs.length){
        pushBlank();
        lines.push("SUB-OPTIONS (PRICE SEPARATELY)");
        subs.forEach(o=>{
          const totalR = o.mls.reduce((sum,l)=>sum+(parseInt((l.r_value||"").replace(/\D/g,""))||0),0);
          lines.push(`- *${(o.label||"").toUpperCase()}* — ${[...o.floors].sort(compareFloors).join(", ")?[...o.floors].sort(compareFloors).join(", ")+" — ":""}${o.area_type}`);
          lines.push(`  ${specOf(o.mls)}${totalR>0?` (Total R${totalR})`:""} - ${num(o.sqft)}ft²`);
          if(o.note) lines.push(`  📝 ${o.note}`);
        });
      }
      const text = lines.join("\n");
      if(how==="notes"){
        if(navigator.share){ try{ await navigator.share({ text }); }catch(e){ /* closed the share sheet */ } return; }
        try{ await navigator.clipboard.writeText(text); alert("Copied. Paste it into your notes."); }
        catch(e){ alert("Could not copy automatically. Use Send to Office instead."); }
        return;
      }
      const subject = encodeURIComponent(`Field Estimate - ${invoice?.address||customer?.name||"HERS job"}`);
      window.location.href = `mailto:?subject=${subject}&body=${encodeURIComponent(text)}`;
    }catch(err){
      alert("Could not prepare the message: "+(err.message||JSON.stringify(err)));
    }
  }

  // ── Push to insulation ──
  // The material lines of an area: one per combo layer, or just the one.
  function insLines(a){
    const ml = (a.mat_lines||[]).filter(l=>l && (l.material||l.thickness_in||l.r_value));
    if(ml.length) return ml.map(l=>({material:l.material==="__combo__"?"":(l.material||""),thickness_in:l.thickness_in||"",r_value:l.r_value||""}));
    return [{material:a.material==="__combo__"?"":(a.material||""),thickness_in:a.thickness_in||"",r_value:a.r_value||""}];
  }

  async function pushToInsulation(){
    if(!invoice?.customer_id) return;
    if(pushLockRef.current) return; // already pushing - block a second overlapping call synchronously

    // Multifamily: insulation works at the BUILDING level, not per-unit -
    // pull every unit's measurements and sum matching floor+area_type+
    // material combos together, rather than only pushing whichever unit
    // happens to be open in memory right now.
    let buildingAreas = areas;
    if(mode==="estimate" && unitLabels.length>1){
      const fmRows = await Promise.all(unitLabels.map(ul=>
        supabase.from("hers_field_measurements").select("areas").eq("hers_estimate_id",estimateId).eq("unit_label",ul).maybeSingle()
      ));
      const combined = {};
      fmRows.forEach(({data:fm})=>{
        const savedAreas = Array.isArray(fm?.areas) ? fm.areas : (typeof fm?.areas==="string" ? JSON.parse(fm.areas||"[]") : []);
        let flatByFloor = {};
        if(savedAreas.length && savedAreas[0]?.floor_name){
          savedAreas.forEach(f=>{ flatByFloor[f.floor_name] = (f.areas||[]); });
        } else {
          flatByFloor["Other"] = savedAreas;
        }
        Object.entries(flatByFloor).forEach(([floorName,floorAreas])=>{
          if(!combined[floorName]) combined[floorName]=[];
          floorAreas.filter(a=>a.area_type&&a.sqft>0).forEach(a=>{
            const pieces = (a.measurements||[]).map(m=>({h:m.h,l:m.l,q:m.q||1,sqft:m.sqft}));
            const lineKey = JSON.stringify(insLines(a).map(l=>[l.material,l.thickness_in,l.r_value]));
            const existing = combined[floorName].find(x=>x.area_type===a.area_type && x._lineKey===lineKey);
            if(existing){ existing.sqft += Number(a.sqft); existing.measurements.push(...pieces); }
            else { combined[floorName].push({ ...a, sqft:Number(a.sqft), measurements:pieces, _lineKey:lineKey }); }
          });
        });
      });
      buildingAreas = combined;
    }

    const allAreas = Object.values(buildingAreas).flat().filter(a=>a.area_type&&a.sqft>0);
    if(!allAreas.length){ alert("No completed areas to push."); return; }
    if(!window.confirm("Push measurements to the insulation estimate?\n\nIf no insulation estimate exists for this customer, a new one will be created.")) return;
    if(pushLockRef.current) return; // re-check right before committing - a concurrent call could have started during the confirm() dialog
    pushLockRef.current = true;
    setPushing(true);
    try {
      let proj = null;
      const { data:projs } = await supabase.from("projects").select("id,name,address").eq("lead_id",invoice.customer_id).order("created_at",{ascending:false}).limit(5);

      if(projs?.length){
        proj = projs.find(p=>(p.address||"").toLowerCase().includes((invoice.address||"").split(",")[0].toLowerCase()))||projs[0];
      } else {
        const { data:newProj, error:projErr } = await supabase.from("projects").insert([{
          lead_id: invoice.customer_id,
          company_id: invoice.company_id,
          name: invoice.address || "HERS Estimate",
          address: invoice.address || "",
          status: "New",
        }]).select().single();
        if(projErr) throw projErr;
        proj = newProj;
      }

      if(invoice.address && (!proj.address || proj.address !== invoice.address)){
        await supabase.from("projects").update({address:invoice.address}).eq("id",proj.id);
      }

      // Get the floor names from HERS measurement areas
      const hersFloorNames = [...new Set(
        Object.entries(buildingAreas).flatMap(([floorName, floorAreas]) =>
          floorAreas.filter(a=>a.area_type&&a.sqft>0).map(()=>floorName)
        )
      )];

      // Get or create matching floors in the insulation project
      let { data:projFloors } = await supabase.from("floors").select("*").eq("project_id",proj.id).order("order_index");
      const floorNameToId = {};
      (projFloors||[]).forEach(f=>{ floorNameToId[f.name]=f.id; });

      // Create any missing floors
      for(let i=0; i<hersFloorNames.length; i++){
        const name = hersFloorNames[i];
        if(!floorNameToId[name]){
          const { data:newFloor } = await supabase.from("floors").insert([{
            project_id: proj.id,
            company_id: invoice.company_id,
            name,
            order_index: (Object.keys(floorNameToId).length + i + 1) * 10,
          }]).select().single();
          if(newFloor) floorNameToId[name] = newFloor.id;
        }
      }

      // Get existing areas to avoid duplicates
      const { data:existing } = await supabase.from("areas").select("id,area_type,floor_id,order_index").eq("project_id",proj.id);
      const existingMap = {};
      (existing||[]).filter(a=>(Number(a.order_index)||0)%10===0).sort((x,y)=>(Number(x.order_index)||0)-(Number(y.order_index)||0))
        .forEach(a=>{ const k=`${a.area_type}__${a.floor_id}`; if(!existingMap[k]) existingMap[k]=a; });
      // New rows go after everything already in the estimate (the insulation
      // screen reads rows at multiples of 10 as the main area rows).
      let nextOrder = ((existing||[]).reduce((m,a)=>Math.max(m,Number(a.order_index)||0),-10)+10);
      nextOrder = Math.ceil(nextOrder/10)*10;
      const usedKeys = new Set();

      // Write the area's individual H x L pieces (with quantity) into the
      // insulation estimate's segments. Without these the insulation screen only
      // has the total and shows it as one piece, e.g. 1 x 600.
      async function writeSegments(areaId, pieces){
        if(!areaId || !pieces?.length) return;
        await supabase.from("segments").delete().eq("area_id", areaId);
        const { error:segErr } = await supabase.from("segments").insert(pieces.map(m=>({
          area_id: areaId, height: m.h, length: m.l, qty: m.q||1, sqft: m.sqft,
          source: "field", company_id: invoice.company_id,
        })));
        if(segErr) throw segErr;
      }

      let updated=0, created=0;

      // Push each floor's areas with correct floor mapping
      for(const [floorName, floorAreas] of Object.entries(buildingAreas)){
        const floorId = floorNameToId[floorName];
        if(!floorId) continue;

        for(const area of floorAreas.filter(a=>a.area_type&&a.sqft>0)){
          const key = `${area.area_type}__${floorId}`;
          const lines = insLines(area);
          const pieces = (area.measurements||[]).map(m=>({h:m.h,l:m.l,q:m.q||1,sqft:m.sqft}));
          // The first row carries everything about the area (options, deduct,
          // paint, note, phase, optional); extra combo layers are extra rows
          // at order_index +1, +2... exactly as the insulation estimate saves them.
          const rowFor = (ln, first) => ({
            project_id: proj.id,
            floor_id: floorId,
            company_id: invoice.company_id,
            area_type: area.area_type,
            sqft: Math.round(area.sqft*100)/100,
            material: ln.material,
            thickness_in: ln.thickness_in || null,
            r_value: ln.r_value,
            options: first ? (area.options||[]) : [],
            paint_sqft: first ? Number(area.paint_sqft||0) : 0,
            deduct_sqft: first ? Number(area.deduct_sqft||0) : 0,
            phase: first ? (area.phase||null) : null,
            is_optional: first ? (area.is_optional||false) : false,
            optional_note: first ? (area.optional_note||"") : "",
            note: first ? (area.note||"") : "",
          });

          let primaryId, baseOrder;
          if(existingMap[key] && !usedKeys.has(key)){
            usedKeys.add(key);
            primaryId = existingMap[key].id;
            baseOrder = Number(existingMap[key].order_index)||0;
            const { project_id, floor_id, company_id, ...upd } = rowFor(lines[0], true);
            const { error:uErr } = await supabase.from("areas").update(upd).eq("id",primaryId);
            if(uErr) throw uErr;
            // clear the old combo layers of this area before writing the new ones
            await supabase.from("areas").delete().eq("project_id",proj.id).eq("floor_id",floorId).gt("order_index",baseOrder).lt("order_index",baseOrder+10);
            updated++;
          } else {
            usedKeys.add(key);
            baseOrder = nextOrder;
            const { data:newArea, error:insErr } = await supabase.from("areas").insert([{ ...rowFor(lines[0], true), order_index: baseOrder }]).select().single();
            if(insErr) throw insErr;
            primaryId = newArea?.id;
            nextOrder += 10;
            created++;
          }
          for(let li=1; li<lines.length && li<10; li++){
            const { error:cErr } = await supabase.from("areas").insert([{ ...rowFor(lines[li], false), order_index: baseOrder+li }]);
            if(cErr) throw cErr;
          }
          await writeSegments(primaryId, pieces);
        }
      }

      alert(`✅ Pushed to insulation estimate — ${updated} updated, ${created} created across ${hersFloorNames.length} floor(s)${mode==="estimate"&&unitLabels.length>1?` (building total across ${unitLabels.length} units)`:""}.\n\nGo to Insulation Estimates to open it.`);
    } catch(err){ alert("Push error: "+(err.message||JSON.stringify(err))); }
    finally { pushLockRef.current = false; setPushing(false); }
  }

  async function pushToBoardPlaster(){
    if(!invoice?.customer_id) return;
    if(pushLockRef.current) return; // shares the lock with pushToInsulation - these can't usefully run concurrently either
    // Push every area type, not just a pre-filtered "relevant" subset - let
    // the user delete whatever doesn't apply to plaster on the other side.
    const defaultThickness = (t)=> t==="Demising Wall" ? '5/8"' : '1/2"';

    let pushAreas = [];
    if(mode==="estimate" && unitLabels.length>1){
      // Multifamily: don't just push whichever unit happens to be open in
      // memory right now - pull every unit's measurements and combine
      // matching floor+area_type combos into the BUILDING's total.
      // Insulation and Board & Plaster work at the building level, not
      // per-unit. Each unit's individual H×L segments are concatenated
      // together (not just summed into one opaque number), so the
      // combined area still has a real measurement breakdown.
      const fmRows = await Promise.all(unitLabels.map(ul=>
        supabase.from("hers_field_measurements").select("areas").eq("hers_estimate_id",estimateId).eq("unit_label",ul).maybeSingle()
      ));
      const combined = {}; // key -> {sqft, measurements}
      fmRows.forEach(({data:fm})=>{
        const savedAreas = Array.isArray(fm?.areas) ? fm.areas : (typeof fm?.areas==="string" ? JSON.parse(fm.areas||"[]") : []);
        let flatAreas = [];
        if(savedAreas.length && savedAreas[0]?.floor_name){
          flatAreas = savedAreas.flatMap(f=>(f.areas||[]).map(a=>({...a,floor:f.floor_name})));
        } else {
          flatAreas = savedAreas.map(a=>({...a,floor:a.floor||"Other"}));
        }
        flatAreas.filter(a=>a.area_type && a.sqft>0)
          .forEach(a=>{
            const key = `${a.floor||"Other"}||${a.area_type}`;
            if(!combined[key]) combined[key] = { sqft:0, measurements:[] };
            combined[key].sqft += Number(a.sqft);
            combined[key].measurements.push(...(a.measurements||[]).map(m=>({h:m.h,l:m.l,q:m.q||1,sqft:m.sqft})));
          });
      });
      pushAreas = Object.entries(combined).map(([key,val])=>{
        const [floor,area_type] = key.split("||");
        return { id:uid(), source:"hers", floor, area_type, sqft:Math.round(val.sqft*100)/100, thickness:defaultThickness(area_type), thicknessOther:"", layers:1, measurements:val.measurements, mh:"",ml:"",mq:"1", deduct:"", note:"", finish:"Smooth skim coat" };
      });
    } else {
      // Single-family: current in-memory state for the one unit is enough
      pushAreas = Object.entries(areas).flatMap(([floorName,floorAreas])=>
        floorAreas.filter(a=>a.area_type && a.sqft>0)
          .map(a=>({ id:uid(), source:"hers", floor:floorName, area_type:a.area_type, sqft:a.sqft, thickness:defaultThickness(a.area_type), thicknessOther:"", layers:1,
            measurements:(a.measurements||[]).map(m=>({h:m.h,l:m.l,q:m.q||1,sqft:m.sqft})), mh:"",ml:"",mq:"1", deduct:a.deduct_sqft||"", note:"", finish:"Smooth skim coat" }))
      );
    }

    if(!pushAreas.length){ alert("No wall/ceiling/fire-blocking areas to push."); return; }
    if(!window.confirm(`Push ${pushAreas.length} area(s) to Board & Plaster?\n\nAreas you added directly in Board & Plaster are kept. Areas from an earlier HERS push are refreshed with these. If no open estimate exists yet, a new Board & Plaster estimate is created.`)) return;
    if(pushLockRef.current) return;
    pushLockRef.current = true;
    setPushing(true);
    hersLog(`Push to Board & Plaster requested (${pushAreas.length} areas)`);
    try {
      const { data:existing } = await supabase.from("board_plaster_estimates")
        .select("id,address,areas,status").eq("customer_id",invoice.customer_id).order("created_at",{ascending:false}).limit(5);
      // Only reuse an estimate that is still open; a finished one (Accepted/Lost)
      // belongs to an earlier job, so this starts a fresh estimate instead.
      const openOnes = (existing||[]).filter(e=>isOpenBPStatus(e.status));
      let target = pickBPTarget(openOnes, invoice.address);

      if(target){
        const { error } = await supabase.from("board_plaster_estimates")
          .update({ areas: mergeBPAreas(target.areas, pushAreas, "hers"), address: target.address||invoice.address, updated_at:new Date().toISOString() })
          .eq("id", target.id);
        if(error) throw error;
      } else {
        const { data:created, error } = await supabase.from("board_plaster_estimates").insert([{
          company_id: invoice.company_id, customer_id: invoice.customer_id,
          address: invoice.address||"", status:"In Progress", areas: pushAreas, line_items:[], payment_schedule:[],
        }]).select().single();
        if(error) throw error;
        target = created;
      }
      hersLog("✅ Push to Board & Plaster completed");
      alert(`✅ Pushed to Board & Plaster.`);
      navigate(`/board-plaster/${target.id}`);
    } catch(err){
      hersLog(`❌ Push to Board & Plaster failed: ${err.message}`);
      alert("Error pushing: "+(err.message||JSON.stringify(err)));
    }
    pushLockRef.current = false;
    setPushing(false);
  }

  async function uploadPhotos(files){
    if(!files?.length) return;
    setUploading(true);
    const errors=[];
    const path_prefix = mode==="estimate"?`${invoice.company_id}/hers/est-${estimateId}`:`${invoice.company_id}/hers/${invoiceId}`;
    const photo_key = mode==="estimate"?{hers_estimate_id:estimateId}:{hers_invoice_id:invoiceId};
    for(const file of Array.from(files)){
      const ext=file.name.split('.').pop();
      const path=`${path_prefix}/${Date.now()}.${ext}`;
      const { error:upErr } = await supabase.storage.from("job-photos").upload(path,file);
      if(upErr){ errors.push(upErr.message); continue; }
      const { data:urlData } = supabase.storage.from("job-photos").getPublicUrl(path);
      await supabase.from("job_photos").insert([{...photo_key,url:urlData.publicUrl,company_id:invoice.company_id}]);
    }
    if(errors.length) alert("Upload failed:\n"+errors.join("\n"));
    await loadData(); setUploading(false);
  }

  async function uploadDocs(files){
    if(!files?.length) return;
    setUploadingDoc(true);
    const path_prefix = mode==="estimate"?`${invoice.company_id}/hers/est-${estimateId}/docs`:`${invoice.company_id}/hers/${invoiceId}/docs`;
    const photo_key = mode==="estimate"?{hers_estimate_id:estimateId}:{hers_invoice_id:invoiceId};
    for(const file of Array.from(files)){
      const path=`${path_prefix}/${Date.now()}_${file.name}`;
      const { error:upErr } = await supabase.storage.from("job-photos").upload(path,file);
      if(upErr){ console.error(upErr); continue; }
      const { data:urlData } = supabase.storage.from("job-photos").getPublicUrl(path);
      await supabase.from("job_photos").insert([{...photo_key,url:urlData.publicUrl,caption:file.name,company_id:invoice.company_id,doc_type:"document"}]);
    }
    await loadData(); setUploadingDoc(false);
  }

  if(loading) return (
    <div style={{minHeight:"100vh",display:"flex",alignItems:"center",justifyContent:"center",fontFamily:"system-ui",color:C.muted}}>Loading…</div>
  );
  if(!invoice) return (
    <div style={{minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",fontFamily:"system-ui",color:C.muted,gap:10}}>
      <div>Invoice not found.</div>
      <button onClick={()=>navigate("/hers/invoices")} style={Btn}>← Back</button>
    </div>
  );

  return (
    <div style={{fontFamily:"system-ui,sans-serif",background:C.bg,minHeight:"100vh",paddingBottom:60}}>

      {saved && (
        <div style={{position:"fixed",top:12,left:"50%",transform:"translateX(-50%)",zIndex:300,
            background:"#059669",color:"#fff",padding:"8px 16px",borderRadius:20,fontSize:12,fontWeight:700,
            boxShadow:"0 4px 16px rgba(0,0,0,.15)",textAlign:"center",maxWidth:"90vw"}}>
          ✅ {skipNote||"Saved!"}
        </div>
      )}

      {/* header */}
      <div style={{position:"sticky",top:0,zIndex:100,background:C.white,borderBottom:`1px solid ${C.border}`,
          padding:"10px 16px",display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,flexWrap:"wrap"}}>
        <button onClick={()=>navigate(-1)} style={Btn}>← Back</button>
        <span style={{fontWeight:700,fontSize:14,flex:1,textAlign:"center"}}>📐 Field Measurements{unitLabel?` — ${unitLabel}`:""}</span>
        <div style={{display:"flex",gap:6,flexWrap:"wrap",justifyContent:"flex-end"}}>
          <DebugLogButton />
          <button onClick={importFromInsulation} disabled={importing}
            style={{...Btn,color:"#7c3aed",borderColor:"#7c3aed",opacity:importing?0.6:1,fontSize:11}}>
            {importing?"…":"⬇ From Insulation"}
          </button>
          <button onClick={pushToInsulation} disabled={pushing}
            style={{...Btn,color:"#0369a1",borderColor:"#0369a1",opacity:pushing?0.6:1,fontSize:11}}>
            {pushing?"…":"⬆ To Insulation"}
          </button>
          <button onClick={pushToBoardPlaster} disabled={pushing}
            style={{...Btn,color:"#b45309",borderColor:"#b45309",opacity:pushing?0.6:1,fontSize:11,display:offersBoardPlaster?"inline-flex":"none"}}>
            {pushing?"…":"🧱 To Board & Plaster"}
          </button>
          <button onClick={()=>{
              const unitQuery = unitLabel ? `?unit=${encodeURIComponent(unitLabel)}` : "";
              navigate(mode==="estimate"?`/hers/ekotrope/estimate/${estimateId}${unitQuery}`:`/hers/ekotrope/${invoiceId}${unitQuery}`);
            }}
            title={unitLabel?"Shows just this unit's report":"Shows the whole-building report"}
            style={{...Btn,color:"#1d4ed8",borderColor:"#1d4ed8",fontSize:11}}>
            🟦 {unitLabel?`This Unit's Report`:`Ekotrope Report`}
          </button>
          <button onClick={save} disabled={saving} style={{...BtnD,opacity:saving?0.6:1}}>
            {saving?"Saving…":"Save"}
          </button>
        </div>
      </div>

      {/* multifamily unit switcher - jump between units without leaving this page */}
      {mode==="estimate" && unitLabels.length>1 && (
        <div style={{background:"#f8fafc",borderBottom:`1px solid ${C.border}`,
            padding:"8px 16px",display:"flex",gap:6,justifyContent:"center",alignItems:"center",flexWrap:"wrap"}}>
          {unitLabels.map((label,i)=>{
            const isActive = unitLabel===label;
            return (
              <div key={i} style={{display:"flex",alignItems:"center"}}>
                <button
                  onClick={()=>navigate(`/hers/measurements/estimate/${estimateId}?unit=${encodeURIComponent(label)}`)}
                  style={{padding:"5px 12px",borderRadius:isActive?"16px 0 0 16px":16,fontSize:12,fontWeight:600,cursor:"pointer",
                    border:`1px solid ${isActive?"#0f172a":C.border}`,
                    borderRight:isActive?"none":undefined,
                    background:isActive?"#0f172a":"#fff",
                    color:isActive?"#fff":C.muted,whiteSpace:"nowrap"}}>
                  {label}
                </button>
                {isActive && (
                  <button
                    title="Rename this unit (e.g. 1A, 2C)"
                    onClick={async()=>{
                      const newName = prompt(`Rename this unit? (currently "${label}")`, label);
                      if(newName===null) return;
                      const trimmed = newName.trim();
                      if(!trimmed || trimmed===label) return;
                      if(unitLabels.includes(trimmed)){ alert(`"${trimmed}" is already used by another unit.`); return; }
                      const newLabels = [...unitLabels];
                      newLabels[i] = trimmed;
                      await supabase.from("hers_estimates").update({ unit_labels: newLabels }).eq("id", estimateId);
                      // Rename the actual measurement row too, if one exists yet
                      await supabase.from("hers_field_measurements").update({ unit_label: trimmed })
                        .eq("hers_estimate_id", estimateId).eq("unit_label", label);
                      setUnitLabels(newLabels);
                      navigate(`/hers/measurements/estimate/${estimateId}?unit=${encodeURIComponent(trimmed)}`);
                    }}
                    style={{padding:"5px 8px",borderRadius:"0 16px 16px 0",fontSize:12,cursor:"pointer",
                      border:"1px solid #0f172a",background:"#0f172a",color:"#fff"}}>
                    ✏️
                  </button>
                )}
              </div>
            );
          })}
          {unitLabel && (
            <button disabled={duplicating}
              onClick={async()=>{
                const otherNames = unitLabels.filter(l=>l!==unitLabel).join(", ");
                const from = prompt(`Copy measurements from which unit into ${unitLabel}? (${otherNames})`);
                if(!from||!from.trim()) return;
                const typed = from.trim();
                const match = unitLabels.find(l=>l.toLowerCase()===typed.toLowerCase());
                if(!match){ alert(`Couldn't find a unit named "${typed}".`); return; }
                setDuplicating(true);
                try {
                  const { data:src } = await supabase.from("hers_field_measurements")
                    .select("*").eq("hers_estimate_id",estimateId).eq("unit_label",match).maybeSingle();
                  if(!src){ alert(`${match} doesn't have any measurements yet - nothing to copy.`); return; }
                  const { id, unit_label, created_at, ...rest } = src;
                  await supabase.from("hers_field_measurements").upsert(
                    { ...rest, hers_estimate_id: estimateId, unit_label: unitLabel },
                    { onConflict: "hers_estimate_id,unit_label" }
                  );
                  alert(`Copied ${match} into ${unitLabel}. Adjust anything that's different, then Save.`);
                  loadData();
                } catch(err){
                  alert("Error duplicating unit: "+(err.message||JSON.stringify(err)));
                }
                setDuplicating(false);
              }}
              style={{padding:"5px 12px",borderRadius:16,fontSize:12,fontWeight:600,cursor:"pointer",
                border:`1px solid ${C.border}`,background:"#fff",color:C.muted,whiteSpace:"nowrap",
                opacity:duplicating?0.5:1,marginLeft:6}}>
              ⧉ Duplicate from…
            </button>
          )}
          <button
            onClick={()=>navigate(`/hers/ekotrope/estimate/${estimateId}`)}
            style={{padding:"5px 12px",borderRadius:16,fontSize:12,fontWeight:600,cursor:"pointer",
              border:"1px solid #1d4ed8",background:"#fff",color:"#1d4ed8",whiteSpace:"nowrap",marginLeft:6}}>
            📊 Whole Building Report
          </button>
        </div>
      )}

      {/* section tabs */}
      <div style={{background:C.white,borderBottom:`1px solid ${C.border}`,
          padding:"8px 16px",display:"flex",gap:6,justifyContent:"center",flexWrap:"wrap"}}>
        {[
          {key:"overview",     label:"📊 Overview",  desc:"Ekotrope, CFA/Volume, Photos & Docs"},
          {key:"measurements", label:"🏗 Insulation", desc:"Area measurements"},
          {key:"windows",      label:"🪟 Windows",    desc:"Window shading"},
        ].map(t=>(
          <button key={t.key} onClick={()=>{setSection(t.key); saveUIState({section:t.key});}} title={t.desc}
            style={{padding:"7px 16px",borderRadius:8,
              border: section===t.key ? "2px solid #059669" : "2px solid transparent",
              background: section===t.key ? "#dcfce7" : "#f8fafc",
              color: section===t.key ? "#059669" : C.muted,
              cursor:"pointer",fontSize:13,fontWeight:700,whiteSpace:"nowrap"}}>
            {t.label}
          </button>
        ))}
      </div>

      <div style={{maxWidth:760,margin:"0 auto",padding:"12px 14px"}}>

        {/* reference — always visible */}
        <div style={{...CARD,background:"#f8fafc",display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:8}}>
          {editingCust ? (
            <div style={{width:"100%"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
                <span style={{fontSize:10,fontWeight:700,color:C.muted,textTransform:"uppercase",letterSpacing:0.4}}>Edit client</span>
                <button onClick={()=>setEditingCust(false)} style={{border:"none",background:"none",color:C.faint,fontSize:16,cursor:"pointer",padding:0,lineHeight:1}}>✕</button>
              </div>
              {[["name","Full name *"],["phone","Phone number"],["email","Email"],["company_name","Company name"]].map(([k,ph])=>(
                <input key={k} placeholder={ph} value={custForm[k]} onChange={e=>setCustForm(p=>({...p,[k]:e.target.value}))}
                  style={{...AI,width:"100%",marginBottom:5,boxSizing:"border-box"}} />
              ))}
              <div style={{display:"flex",gap:6,marginTop:3}}>
                <button onClick={()=>setEditingCust(false)} style={{...Btn,flex:1}}>Cancel</button>
                <button onClick={saveEditCust} disabled={custSaving||!custForm.name.trim()}
                  style={{...Btn,flex:2,background:C.green||"#059669",color:"#fff",opacity:(custSaving||!custForm.name.trim())?0.4:1}}>
                  {custSaving?"Saving…":"Save changes"}
                </button>
              </div>
            </div>
          ) : (
          <>
          <div>
            <div style={{fontSize:13,fontWeight:700,color:C.ink}}>{customer?.name||"Unknown"}</div>
            {customer?.phone && <div style={{fontSize:12,color:C.muted,marginTop:2}}>📞 {customer.phone}</div>}
            {customer?.email && <div style={{fontSize:12,color:C.muted,marginTop:2}}>✉️ {customer.email}</div>}
            {customer?.company_name && <div style={{fontSize:12,color:C.muted,marginTop:2}}>🏢 {customer.company_name}</div>}
            {invoice.address && <div style={{fontSize:12,color:C.muted,marginTop:2}}>📍 {invoice.address}</div>}
          </div>
          {customer?.id && <button onClick={openEditCust} title="Edit this client's info"
            style={{border:"none",background:"none",color:C.muted,fontSize:14,cursor:"pointer",padding:"0 6px",marginLeft:"auto"}}>✏️</button>}
          </>
          )}
          {unitLabels.length>1 && (
            <div style={{background:unitLabel?"#0f172a":"#dc2626",color:"#fff",fontWeight:800,fontSize:14,
                padding:"6px 16px",borderRadius:8,whiteSpace:"nowrap"}}>
              {unitLabel || "⚠ No unit selected"}
            </div>
          )}
        </div>

        {/* ══════════ OVERVIEW TAB ══════════ */}
        {section==="overview" && (
          <>
            {/* bedrooms */}
            <div style={{...CARD,display:"flex",gap:12,alignItems:"center"}}>
              <span style={{fontSize:12,color:C.muted,whiteSpace:"nowrap"}}>Bedrooms</span>
              <input type="number" value={bedrooms} onChange={e=>setBedrooms(e.target.value)} style={{...I,width:80,height:32}} />
            </div>

            {/* Ekotrope Summary */}
            <EkotropeSummary floors={cfaFloors} areas={areas} bedrooms={bedrooms} />

            {/* CFA / Volume */}
            <FloorsEditor floors={cfaFloors} onChange={setCfaFloors} onCommit={()=>setAutoSaveTick(t=>t+1)} unitLabel={unitLabel} />
          </>
        )}

        {/* ══════════ INSULATION MEASUREMENTS TAB ══════════ */}
        {section==="measurements" && (
        <div style={CARD}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
            <div style={{fontSize:11,fontWeight:700,color:C.faint,textTransform:"uppercase",letterSpacing:0.4}}>Measurements</div>
            <span style={{fontSize:12,fontWeight:700,color:C.green}}>{fmt(totalSqft,0)} ft² total</span>
          </div>

          {/* Send only the insulation measurements to the office - same text as the Insulation estimate's Office button */}
          <div style={{display:"flex",gap:6,marginBottom:10}}>
            <button onClick={()=>sendToOffice("email")}
              style={{...Btn,flex:1,color:"#1d4ed8",borderColor:"#1d4ed8",fontSize:12,fontWeight:700}}>
              📤 Send to Office
            </button>
            <button onClick={()=>sendToOffice("notes")}
              title="Share the same text to Notes / Messages"
              style={{...Btn,color:"#475569",fontSize:12}}>
              📝
            </button>
          </div>

          {/* Floor tabs — exact same as insulation estimate */}
          <div style={{display:"flex",flexWrap:"wrap",gap:4,marginBottom:8}}>
            {floors.map(floor=>{
              const act = activeFloor===floor;
              const hasAreas = (areas[floor]||[]).some(a=>a.area_type&&a.sqft>0);
              return (
                <div key={floor} style={{display:"inline-flex",alignItems:"center",borderRadius:8,
                    border:act?"2px solid #059669":"2px solid #86efac",
                    background:act?"#059669":(hasAreas?"#dcfce7":C.white),
                    boxShadow:act?"0 2px 8px rgba(5,150,105,.3)":"none",overflow:"hidden"}}>
                  <button onClick={()=>{setActiveFloor(floor); saveUIState({activeFloor:floor});}}
                    style={{border:"none",background:"none",
                      padding:hasAreas?"7px 14px":"7px 4px 7px 14px",cursor:"pointer",fontSize:13,fontWeight:700,
                      whiteSpace:"nowrap",color:act?"#fff":"#059669"}}>
                    {floor}{hasAreas&&!act&&<span style={{marginLeft:4,fontSize:10}}>✓</span>}
                  </button>
                  {!hasAreas && (
                    <button onClick={()=>deleteFloor(floor)} title={`Delete ${floor} floor`}
                      style={{border:"none",background:"none",cursor:"pointer",padding:"7px 10px 7px 4px",
                        fontSize:12,color:act?"rgba(255,255,255,0.75)":"#94a3b8",lineHeight:1}}>
                      ✕
                    </button>
                  )}
                </div>
              );
            })}
            {addingFloor ? (
              <div style={{display:"flex",gap:4}}>
                <input autoFocus placeholder="Name" value={newFloorName} onChange={e=>setNewFloorName(e.target.value)}
                  onKeyDown={e=>{ if(e.key==="Enter") addFloor(); if(e.key==="Escape") setAddingFloor(false); }}
                  style={{...I,width:80,height:34}} />
                <button onClick={addFloor} style={{...BtnD,padding:"0 8px"}}>✓</button>
                <button onClick={()=>setAddingFloor(false)} style={{...Btn,padding:"0 8px"}}>✕</button>
              </div>
            ) : (
              <button onClick={()=>setAddingFloor(true)}
                style={{padding:"7px 14px",borderRadius:8,border:"2px dashed #86efac",background:"none",
                  color:"#059669",cursor:"pointer",fontSize:13,fontWeight:700,whiteSpace:"nowrap"}}>
                + Floor
              </button>
            )}
          </div>

          {/* Add area button */}
          <button onClick={()=>addArea(activeFloor)}
            style={{width:"100%",padding:"7px",borderRadius:7,border:`1px dashed ${C.border}`,
              background:C.white,color:C.muted,cursor:"pointer",fontSize:12,fontWeight:600,marginBottom:8,height:"auto"}}>
            + Add area to {activeFloor}{unitLabel?` (${unitLabel})`:""}
          </button>

          {/* Areas for active floor */}
          {currentAreas.length===0 ? (
            <div style={{textAlign:"center",padding:"14px",color:C.faint,fontSize:11,background:C.white,
                borderRadius:7,border:`1px solid ${C.border}`}}>
              No areas for {activeFloor} — tap above to add one
            </div>
          ) : (
            <>
              {currentAreas.filter(a=>!(a.area_type&&a.sqft>0)).map((area)=>{
                const realIdx = currentAreas.indexOf(area);
                return (
                  <AreaRow key={area.id} area={area} materials={dropdownMaterials}
                    areaTypes={effectiveAreaTypes} thickOpts={effectiveThickOpts} rVals={effectiveRVals}
                    floors={floors} activeFloor={activeFloor}
                    onChange={(f,v)=>updateArea(activeFloor,realIdx,f,v)}
                    onDelete={()=>deleteArea(activeFloor,realIdx)}
                    onCopy={(toFloors)=>copyAreaToFloors(activeFloor,realIdx,toFloors)}
                    onMove={(toFloor)=>moveArea(activeFloor,realIdx,toFloor)}
                    onSaveCustomAreaType={saveCustomAreaType}
                    onSaveCustomThickOpt={saveCustomThickOpt}
                    onSaveCustomRVal={saveCustomRVal}
                    onMaterialAdded={loadMaterials}
                    onCommit={()=>setAutoSaveTick(t=>t+1)} />
                );
              })}
              {currentAreas.some(a=>a.area_type&&a.sqft>0) && (
                <div style={{fontSize:9,fontWeight:700,color:C.green,textTransform:"uppercase",letterSpacing:0.5,margin:"4px 0 4px 2px"}}>
                  ✓ Completed areas
                </div>
              )}
              {currentAreas.filter(a=>a.area_type&&a.sqft>0).map((area)=>{
                const realIdx = currentAreas.indexOf(area);
                return (
                  <AreaRow key={area.id} area={area} materials={dropdownMaterials}
                    areaTypes={effectiveAreaTypes} thickOpts={effectiveThickOpts} rVals={effectiveRVals}
                    floors={floors} activeFloor={activeFloor}
                    onChange={(f,v)=>updateArea(activeFloor,realIdx,f,v)}
                    onDelete={()=>deleteArea(activeFloor,realIdx)}
                    onCopy={(toFloors)=>copyAreaToFloors(activeFloor,realIdx,toFloors)}
                    onMove={(toFloor)=>moveArea(activeFloor,realIdx,toFloor)}
                    onSaveCustomAreaType={saveCustomAreaType}
                    onSaveCustomThickOpt={saveCustomThickOpt}
                    onSaveCustomRVal={saveCustomRVal}
                    onMaterialAdded={loadMaterials}
                    onCommit={()=>setAutoSaveTick(t=>t+1)} />
                );
              })}
            </>
          )}

          {currentAreas.length>0 && (
            <div style={{display:"flex",justifyContent:"space-between",padding:"5px 10px",background:C.white,
                borderRadius:6,border:`1px solid ${C.border}`,marginTop:6,fontSize:11}}>
              <span style={{color:C.muted,fontWeight:600}}>{activeFloor} total</span>
              <span style={{fontWeight:700,color:C.green}}>{fmt(currentAreas.reduce((s,a)=>s+(a.sqft||0),0),0)} ft²</span>
            </div>
          )}
        </div>
        )}

        {/* ══════════ WINDOWS TAB ══════════ */}
        {section==="windows" && (
          <WindowsEditor windows={windows} onChange={setWindows} floorOptions={floors} onCommit={()=>setAutoSaveTick(t=>t+1)} unitLabel={unitLabel} />
        )}

        {/* ══════════ OVERVIEW TAB (continued) — Notes, Photos, Documents ══════════ */}
        {section==="overview" && (
        <>
        <div style={CARD}>
          <div style={{fontSize:11,fontWeight:700,color:C.faint,textTransform:"uppercase",letterSpacing:0.4,marginBottom:8}}>Notes</div>
          <textarea placeholder="Notes from the field…" value={notes} onChange={e=>setNotes(e.target.value)}
            rows={2} style={{...I,height:"auto",padding:"8px",resize:"none",fontFamily:"inherit"}} />
        </div>

        {/* Photos */}
        <div style={CARD}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
            <div style={{fontSize:11,fontWeight:700,color:C.faint,textTransform:"uppercase",letterSpacing:0.4}}>📷 Photos</div>
            <div style={{display:"flex",gap:6}}>
              <label style={{border:"none",background:C.ink,color:"white",padding:"6px 12px",borderRadius:8,cursor:"pointer",fontSize:11,fontWeight:700}}>
                📷 Camera<input type="file" accept="image/*" capture="environment" multiple style={{display:"none"}} onChange={e=>uploadPhotos(e.target.files)} />
              </label>
              <label style={{border:`1px solid ${C.border}`,background:"white",color:"#374151",padding:"6px 12px",borderRadius:8,cursor:"pointer",fontSize:11,fontWeight:700}}>
                🖼 Gallery<input type="file" accept="image/*" multiple style={{display:"none"}} onChange={e=>uploadPhotos(e.target.files)} />
              </label>
            </div>
          </div>
          {uploading && <div style={{textAlign:"center",padding:"12px 0",fontSize:12,color:C.muted}}>Uploading…</div>}
          {photos.length===0
            ? <div style={{textAlign:"center",padding:"20px 0",color:C.faint,fontSize:12}}>No photos yet</div>
            : <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:6}}>
                {photos.map(ph=>(
                  <div key={ph.id} style={{position:"relative",paddingBottom:"100%",borderRadius:8,overflow:"hidden",background:"#f1f5f9"}}>
                    <img src={ph.url} alt="" style={{position:"absolute",inset:0,width:"100%",height:"100%",objectFit:"cover",cursor:"pointer"}} onClick={()=>window.open(ph.url,"_blank")} />
                  </div>
                ))}
              </div>
          }
        </div>

        {/* Documents */}
        <div style={CARD}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
            <div style={{fontSize:11,fontWeight:700,color:C.faint,textTransform:"uppercase",letterSpacing:0.4}}>📁 Documents &amp; Drawings</div>
            <label style={{border:"none",background:C.ink,color:"white",padding:"6px 12px",borderRadius:8,cursor:"pointer",fontSize:11,fontWeight:700,display:"inline-block"}}>
              + Upload<input type="file" accept="application/pdf,image/*,.dwg,.dxf,.doc,.docx" multiple style={{display:"none"}} onChange={e=>uploadDocs(e.target.files)} />
            </label>
          </div>
          {uploadingDoc && <div style={{fontSize:12,color:C.muted,textAlign:"center",padding:"8px 0"}}>Uploading…</div>}
          {docs.length===0
            ? <div style={{textAlign:"center",padding:"16px 0",color:C.faint,fontSize:12}}>No documents yet</div>
            : <div style={{display:"flex",flexDirection:"column",gap:6}}>
                {docs.map(d=>(
                  <div key={d.id} style={{display:"flex",alignItems:"center",gap:10,padding:"8px 10px",background:"#f8fafc",borderRadius:8,border:`1px solid ${C.border}`}}>
                    <span style={{fontSize:18}}>{(d.caption||"").toLowerCase().endsWith(".pdf")?"📄":"📎"}</span>
                    <span style={{flex:1,fontSize:12,color:"#374151",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{d.caption||"Document"}</span>
                    <button onClick={()=>window.open(d.url,"_blank")} style={{border:"none",background:"#eff6ff",color:"#3b82f6",padding:"4px 10px",borderRadius:6,cursor:"pointer",fontSize:11,fontWeight:700,flexShrink:0}}>Open</button>
                  </div>
                ))}
              </div>
          }
        </div>
        </>
        )}
      </div>
      {deleteConfirmInfo && createPortal(
        <div onClick={()=>setDeleteConfirmInfo(null)}
          style={{position:"fixed",inset:0,zIndex:9999,background:"rgba(15,23,42,0.45)",
            display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
          <div onClick={e=>e.stopPropagation()}
            style={{background:"#fff",borderRadius:12,padding:16,width:"100%",maxWidth:300,
              boxShadow:"0 12px 32px rgba(0,0,0,.25)"}}>
            <div style={{fontSize:13,fontWeight:800,color:C.ink,marginBottom:6}}>"{deleteConfirmInfo.area.area_type||"This area"}" already has {fmt(deleteConfirmInfo.area.sqft||0,0)} ft² measured.</div>
            <div style={{fontSize:12,color:C.muted,marginBottom:14,lineHeight:1.5}}>
              Do you still want to delete it?
            </div>
            <div style={{display:"flex",gap:8}}>
              <button autoFocus onClick={()=>setDeleteConfirmInfo(null)} style={{flex:1,border:"none",background:"#dc2626",color:"#fff",borderRadius:7,padding:"9px 0",fontSize:12,fontWeight:700,cursor:"pointer"}}>No</button>
              <button onClick={confirmDeleteArea} style={{flex:1,border:`1px solid ${C.border}`,background:"#fff",color:C.muted,borderRadius:7,padding:"9px 0",fontSize:12,fontWeight:600,cursor:"pointer"}}>Yes, delete</button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

// A text box that grows to a new line when the text reaches the edge, so a long
// note can always be read and edited to the last word (also on the phone).
// Enter just closes the keyboard - notes stay one paragraph.
function AutoGrowText({ value, onChange, placeholder, style }) {
  const ref = useRef(null);
  const fit = () => { const el = ref.current; if(!el) return; el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; };
  useEffect(fit, [value]);
  useEffect(()=>{ window.addEventListener("resize", fit); return ()=>window.removeEventListener("resize", fit); },[]);
  return (
    <textarea ref={ref} rows={1} value={value} placeholder={placeholder}
      onChange={e=>onChange(e.target.value)}
      onFocus={fit}
      onKeyDown={e=>{ if(e.key==="Enter"){ e.preventDefault(); e.target.blur(); } }}
      style={{ ...style, height:"auto", minHeight:30, resize:"none", overflow:"hidden", lineHeight:1.35,
               padding:"6px 8px", boxSizing:"border-box", fontFamily:"inherit", display:"block" }} />
  );
}

// A dropdown that always ends with "✏️ Other": choosing it turns the field into a
// text box; whatever is typed is used (and remembered through onSaveNew).
function OtherSelect({ value: rawValue, options: rawOptions, placeholder, onChange, onSaveNew, style, extra }) {
  const [typing,setTyping] = useState(false);
  const [draft,setDraft]   = useState("");
  const value   = rawValue==null ? "" : String(rawValue);
  const options = (Array.isArray(rawOptions)?rawOptions:[]).map(o=>String(o));
  const inList = !value || value.startsWith("__") || options.includes(value);
  function commit(){
    const v = draft.trim();
    setTyping(false); setDraft("");
    if(v){ onChange(v); onSaveNew?.(v); }
  }
  if(typing){
    return (
      <input autoFocus placeholder="Type, press Enter" value={draft}
        onChange={e=>setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={e=>{ if(e.key==="Enter"){ e.preventDefault(); commit(); } if(e.key==="Escape"){ setTyping(false); setDraft(""); } }}
        style={{...style, border:"2px solid #059669", borderRadius:6, padding:"0 6px"}} />
    );
  }
  return (
    <select style={style} value={inList?(value||""):"__typed__"}
      onChange={e=>{ if(e.target.value==="__other__"){ setTyping(true); } else if(e.target.value!=="__typed__"){ onChange(e.target.value); } }}>
      <option value="">{placeholder}</option>
      {options.map(o=><option key={o} value={o}>{o}</option>)}
      {!inList && <option value="__typed__">{value}</option>}
      {(extra||[]).map(x=><option key={x.value} value={x.value}>{x.label}</option>)}
      <option value="__other__">✏️ Other</option>
    </select>
  );
}
