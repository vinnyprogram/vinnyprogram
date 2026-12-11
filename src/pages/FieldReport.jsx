import React, { useState, useEffect, useMemo } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { makeScopeCompare } from "../lib/floorSort";
import { optionalLayerInfo } from "../lib/optionalLayers";

// Display-only formatting: "R-30" -> "R30" (matches the same change made in
// the estimate panel) - only affects how it's shown here, not stored data.
function formatRValue(v) {
  return (v || "").replace(/-/g, "");
}

// Scope-of-work ordering - roughly "most structurally important first"
// rather than floor order, matching the same priority used in the estimate
// panel so the office report and the working panel read in the same order.
function areaTypePriority(areaType){
  const t=(areaType||"").toLowerCase();
  if(t.includes("roof")) return 0;
  if(t.includes("exterior")) return 1;
  if(t.includes("concrete")) return 2;
  if(t.includes("demising")) return 3;
  if(t.includes("interior")) return 4;
  if(t.includes("garage")) return 5;
  if(t.includes("basement")) return 6;
  return 7;
}

const scopeCompare = makeScopeCompare(areaTypePriority);

const COMPANY = {
  name:         "Bright Choice Insulation",
  address:      "69 Watson Street | Brockton, Massachusetts 02301",
  phone:        "(781) 507-3199",
  email:        "info@brightchoiceinsulation.com",
  website:      "https://brightchoiceinsulation.com/",
};

function fmtDate(d) {
  return new Date(d||Date.now()).toLocaleDateString("en-US",
    { month:"short", day:"numeric", year:"numeric" });
}
function fmt(n) {
  return Number(n||0).toLocaleString("en-US",{maximumFractionDigits:0});
}

export default function FieldReport() {
  const { projectId } = useParams();
  const navigate      = useNavigate();

  const [project,  setProject]  = useState(null);
  const [lead,     setLead]     = useState(null);
  const [areas,    setAreas]    = useState([]);
  const [floors,   setFloors]   = useState([]);
  const [segments, setSegments] = useState([]);
  // Customer-choice options (areas marked optional), built the same way as the
  // regular scope: the primary row carries the flags (optional, deductions,
  // paint, notes) and the rows right after it are the extra combo layers.
  // Before, only rows flagged optional were read, so combo layers, measurements,
  // deductions and paint were all dropped from the options.
  const optGroupMapComputed = useMemo(()=>{
    const all = [...(areas||[])].sort((a,b)=>a.order_index-b.order_index);
    const byKey = {};
    all.filter(p=>p.is_optional && p.area_type && p.order_index%10===0).forEach(p=>{
      const combos = all.filter(s=>s.floor_id===p.floor_id && s.order_index>p.order_index && s.order_index<p.order_index+10);
      const materials = [p,...combos].map(r=>({material:r.material||"",thickness_in:r.thickness_in||"",r_value:r.r_value||""}));
      const hasFoam = materials.some(ml=>{ const m=(ml.material||"").toLowerCase(); return m.includes("closed")||m.includes("open cell")||m.includes("open-cell"); });
      const fl = (floors||[]).find(f=>f.id===p.floor_id)||null;
      const key = p.area_type+"||||"+materials.map(m=>m.material+"|"+m.thickness_in+"|"+m.r_value).join("~");
      if(!byKey[key]) byKey[key]={area_type:p.area_type,floors:[],materials,sqft:0,deduct:0,paint_sqft:0,segs:[],notes:[]};
      const g = byKey[key];
      if(fl && !g.floors.find(f=>f.id===fl.id)) g.floors.push(fl);
      g.sqft += Number(p.sqft)||0;
      g.deduct += Number(p.deduct_sqft)||0;
      if(hasFoam) g.paint_sqft += Number(p.paint_sqft)||0;
      g.segs.push(...(segments||[]).filter(s=>s.area_id===p.id));
      if(p.optional_note && p.optional_note.trim()) g.notes.push({floor:fl?.name||"",text:p.optional_note.trim()});
      if(p.note && p.note.trim()) g.notes.push({floor:fl?.name||"",text:p.note.trim()});
    });
    const sortedOpts = Object.values(byKey).sort(scopeCompare);
    return Object.fromEntries(sortedOpts.map((g,i)=>[i,g]));
  },[areas,floors,segments]);
  const [user,     setUser]     = useState(null);
  const [loading,  setLoading]  = useState(true);
  const [options,  setOptions]  = useState([]);  // optional items

  useEffect(()=>{
    if(!projectId) return;
    async function load() {
      try {
        const { data:{ user } } = await supabase.auth.getUser();
        setUser(user);

        const { data:proj, error:pe } = await supabase.from("projects")
          .select("*").eq("id", projectId).single();
        console.log("Project:", proj, "Error:", pe);
        if(!proj){ setLoading(false); return; }
        setProject(proj);

        if(proj.lead_id){
          const { data:l, error:le } = await supabase.from("customers")
            .select("*").eq("id", proj.lead_id).single();
          console.log("Lead:", l, "Error:", le);
          setLead(l);
        }

        const { data:fl, error:fe } = await supabase.from("floors")
          .select("*").eq("project_id", projectId).order("order_index");
        console.log("Floors:", fl, "Error:", fe);
        setFloors(fl||[]);

        const { data:ar, error:ae } = await supabase.from("areas")
          .select("*").eq("project_id", projectId).order("order_index");
        console.log("Areas:", ar, "Error:", ae);
        setAreas(ar||[]);

        if(ar&&ar.length>0){
          const areaIds = ar.map(a=>a.id);
          const { data:segs } = await supabase.from("segments")
            .select("*").in("area_id", areaIds);
          setSegments(segs||[]);
        }
      } catch(err) {
        console.error("Load error:", err);
      }
      setLoading(false);
    }
    load();
  },[projectId]);

    // Floors that were never used (no areas on them) are only an empty name in
    // the database. Clean them up when the estimate goes to the office. Checks
    // the saved data itself, never touches a floor that has even one area, only
    // looks at this project, and does nothing if it would leave no floors at all.
    async function removeEmptyFloors() {
      try{
        const { data:fl } = await supabase.from("floors").select("id").eq("project_id", projectId);
        const { data:ar } = await supabase.from("areas").select("floor_id").eq("project_id", projectId);
        const used = new Set((ar||[]).map(a=>a.floor_id));
        const empty = (fl||[]).filter(f=>!used.has(f.id)).map(f=>f.id);
        if(empty.length===0 || empty.length===(fl||[]).length) return;
        await supabase.from("floors").delete().in("id", empty).eq("project_id", projectId);
      }catch(e){ console.warn("Empty floor cleanup skipped:", e?.message); }
    }

    // mode "notes": same text as the office email, shared to the phone's share
    // sheet (Notes, Messages...). It changes nothing in the estimate - no status
    // change and no floor clean-up - only the Email Office button does that.
    async function sendEmail(mode) {
      if(mode!=="notes"){
        await removeEmptyFloors();
        if((project?.pipeline_status||"Draft")==="Measured"){
          await supabase.from("projects").update({pipeline_status:"Sent to Office"}).eq("id",projectId);
          setProject(p=>({...p, pipeline_status:"Sent to Office"}));
        }
      }
      const subject = encodeURIComponent(
        `Field Estimate - ${project?.address||project?.name||"New Project"}`
      );
    const lines = [];
    // Avoids ever pushing two blank lines back-to-back - the SCOPE OF WORK
    // loop below adds a spacer after every area, and the section right
    // after it (OPTIONS / Additional Notes / sign-off) also wants a spacer
    // before it, so without this guard those would stack into a double gap.
    function pushBlank(){ if(lines.length && lines[lines.length-1]!=="") lines.push(""); }
    lines.push(`${project?.address||""}`);
    lines.push("");
    lines.push("CUSTOMER");
    lines.push(`${lead?.name||""}`);
    lines.push(`${lead?.phone||""}`);
    if(lead?.company_name) lines.push(`${lead.company_name}`);
    if(lead?.email) lines.push(`${lead.email}`);
    lines.push("");

    // Job Info — was missing from the email entirely before
    const jobInfoLines = [];
    if(crewNotes.const_type) jobInfoLines.push(`Type: ${crewNotes.const_type}`);
    if(crewNotes.fire_blocking) jobInfoLines.push(`Fire Blocking: ${crewNotes.fire_blocking}`);
    if(crewNotes.ladder) jobInfoLines.push(`Ladder: ${crewNotes.ladder}`);
    if(crewNotes.parking) jobInfoLines.push(`Parking: ${crewNotes.parking}`);
    if(crewNotes.units) jobInfoLines.push(`Units: ${crewNotes.units}`);
    if(jobInfoLines.length){
      lines.push("JOB INFO");
      lines.push(jobInfoLines.join("  ·  "));
      if(crewNotes.extra_notes) lines.push(crewNotes.extra_notes);
      lines.push("");
    }

   // Group by floor + area_type + material/thick/r_value, ordered by floor sequence
   // Group by area_type + material + thickness + R-value ONLY (merge across floors)
   // Optional areas (⭐) are excluded here - they get their own section below,
   // same as the printed report. Mixing them in was the bug: sqft totals were
   // silently combining regular scope with customer-choice options.
    lines.push("SCOPE OF WORK");
    const optLayerIds = optionalLayerInfo(areas).layerIds;
    const sortedAreas = [...areas].filter(a=>!a.is_optional && !optLayerIds.has(a.id)).sort((a,b)=>a.order_index-b.order_index);
    const primaryAreas = sortedAreas.filter(a=>a.order_index%10===0);
    const physicalAreas = primaryAreas.map(p=>{
      const combos = sortedAreas.filter(s=>s.floor_id===p.floor_id && s.order_index>p.order_index && s.order_index<p.order_index+10);
      const mls = [{material:p.material,thickness_in:p.thickness_in,r_value:p.r_value}, ...combos.map(c=>({material:c.material,thickness_in:c.thickness_in,r_value:c.r_value}))];
      return { area_type:p.area_type, floor_id:p.floor_id, sqft:p.sqft||0, deduct_sqft:p.deduct_sqft||0, paint_sqft:p.paint_sqft||0, id:p.id, mat_lines:mls, note:p.note||"" };
    });
    const groupMap = {};
    physicalAreas.forEach(a=>{
      const fl = floors.find(f=>f.id===a.floor_id);
      const floorIdx = floors.findIndex(f=>f.id===a.floor_id);
      const specKey = a.mat_lines.map(ml=>`${ml.material}|${ml.thickness_in}|${ml.r_value}`).join("~");
      const key = (a.area_type||"")+"||||"+specKey;
      if(!groupMap[key]) groupMap[key]={
        floors: [], floorOrder: floorIdx, area_type:a.area_type, mat_lines:a.mat_lines,
        sqft:0, deduct:0, paint_sqft:0, segs:[], notes:[],
      };
      const g = groupMap[key];
      if(fl && !g.floors.find(f=>f.id===fl.id)) g.floors.push(fl);
      if(floorIdx < g.floorOrder) g.floorOrder = floorIdx;
      g.sqft += a.sqft||0;
      g.deduct += Number(a.deduct_sqft)||0;
      // Paint only ever applies over spray foam. A paint_sqft value left
      // over from before the material was switched to something else
      // (batt, board, etc.) must not resurface here just because it's
      // still sitting in the row - same rule as the estimate editor.
      const areaHasFoam = a.mat_lines.some(ml=>{
        const m=(ml.material||"").toLowerCase();
        return m.includes("closed")||m.includes("open cell")||m.includes("open-cell");
      });
      if(areaHasFoam) g.paint_sqft += Number(a.paint_sqft)||0;
      g.segs.push(...segments.filter(s=>s.area_id===a.id));
      if(a.note && a.note.trim()) g.notes.push({floor:fl?.name||"",text:a.note.trim()});
    });
    const groups = Object.values(groupMap).sort(scopeCompare);
    groups.forEach(g=>{
      const thick = g.mat_lines[0]?.thickness_in || "";
      const specs = g.mat_lines.map(ml=>[ml.material,formatRValue(ml.r_value)].filter(Boolean).join(" ")).filter(Boolean);
      const spec = g.mat_lines.length>1
        ? [thick,"Combo:",specs.join(" + ")].filter(Boolean).join(" ")
        : [thick,specs[0]].filter(Boolean).join(" ");
      const floorLabel = g.floors
        .sort((a,b)=>floors.findIndex(f=>f.id===a.id)-floors.findIndex(f=>f.id===b.id))
        .map(f=>f.name).join(", ");
      const measStr = g.segs.length>0
        ? g.segs.map(s=>`${s.height}x${s.length}${s.qty>1?`x${s.qty}`:""}`).join("  ")
        : "";
      const showFloorOnNote = g.floors.length>1;
      lines.push(`${floorLabel?floorLabel+": ":""}${g.area_type} ${spec} - ${fmt(g.sqft)}ft²${g.deduct>0?` (−${fmt(g.deduct)}ft² deducted)`:""}`);
      if(measStr) lines.push(`  ${measStr}`);
      if(g.paint_sqft>0) lines.push(`  🎨 Intumescent paint: ${fmt(g.paint_sqft)} ft²`);
      g.notes.forEach(n=>lines.push(`  📝 ${showFloorOnNote&&n.floor?`${n.floor}: `:""}${n.text}`));
      lines.push("");
    });

    // ⭐ Options (Customer Choice) — the areas marked "optional", same section
    // the printed report shows separately with its own sqft/materials.
    if(Object.keys(optGroupMapComputed).length>0){
      pushBlank();
      lines.push("OPTIONS (CUSTOMER CHOICE)");
      Object.values(optGroupMapComputed).forEach(g=>{
        const specs = g.materials.map(ml=>[ml.material,formatRValue(ml.r_value)].filter(Boolean).join(" ")).filter(Boolean);
        const thick = g.materials[0]?.thickness_in||"";
        const matLabel = g.materials.length>1 ? [thick,"Combo:",specs.join(" + ")].filter(Boolean).join(" ") : [thick,specs[0]].filter(Boolean).join(" ");
        const floorLabel = g.floors.map(f=>f.name).join(", ");
        const measStr = g.segs.length>0 ? g.segs.map(s=>`${s.height}x${s.length}${s.qty>1?`x${s.qty}`:""}`).join("  ") : "";
        lines.push(`- ${floorLabel?floorLabel+": ":""}${g.area_type} ${matLabel} - ${fmt(g.sqft)}ft²${g.deduct>0?` (−${fmt(g.deduct)}ft² deducted)`:""}`);
        if(measStr) lines.push(`  ${measStr}`);
        if(g.paint_sqft>0) lines.push(`  🎨 Intumescent paint: ${fmt(g.paint_sqft)} ft²`);
        const seen = new Set();
        g.notes.forEach(n=>{ if(seen.has(n.text)) return; seen.add(n.text); lines.push(`  📝 ${n.text}`); });
      });
    }

    // ⚡ Sub-options (per-area alternatives from "+ Add Option") — this was
    // missing from the email entirely before, even though the on-screen
    // print view already showed it correctly.
    const emailSubOpts = areas.filter(a=>a.area_type&&a.sqft>0).flatMap(a=>{
      try{
        const opts = Array.isArray(a.options)?a.options:(typeof a.options==="string"?JSON.parse(a.options||"[]"):[]);
        return (opts||[]).filter(o=>o.material||o.label).map((o,oi)=>({...o,_area:a,_oi:oi}));
      }catch(e){ return []; }
    });
    if(emailSubOpts.length){
      pushBlank();
      lines.push("SUB-OPTIONS (PRICE SEPARATELY)");
      emailSubOpts.forEach(o=>{
        const fl = floors.find(f=>f.id===o._area.floor_id);
        const optMls=(o.mat_lines||[]).length>0?o.mat_lines:[{material:o.material||"",thickness_in:o.thickness_in||o._area?.thickness_in||"",r_value:o.r_value||o._area?.r_value||""}];
        const matLabel=(optMls.length>1?[optMls[0]?.thickness_in,"Combo:",optMls.map(ml=>[ml.material,formatRValue(ml.r_value)].filter(Boolean).join(" ")).join(" + ")].filter(Boolean).join(" "):[optMls[0]?.thickness_in,optMls[0]?.material,formatRValue(optMls[0]?.r_value)].filter(Boolean).join(" "));
        const optTotalR = optMls.reduce((sum,ml)=>{
          const r = parseInt((ml.r_value||"").replace(/\D/g,""))||0;
          return sum+r;
        },0);
        lines.push(`- *${(o.label||"").toUpperCase()}* — ${fl?.name?fl.name+" — ":""}${o._area.area_type}`);
        lines.push(`  ${matLabel}${optTotalR>0?` (Total R${optTotalR})`:""} - ${o._area.sqft}ft²`);
        if(o.note) lines.push(`  📝 ${o.note}`);
      });
    }

    // Manually-typed optional items (separate free-text list, if used)
    if(options.length){
      pushBlank();
      lines.push("Additional Notes:");
      options.forEach(o=>{
        lines.push(`${o.label}: ${o.description}`);
      });
    }

    // No sign-off line here anymore - it was showing whoever's logged-in
    // account email (no display name set), which showed up as an unwanted
    // personal email address in client-facing correspondence.
    if(mode==="notes"){
      // The address is already the first line, so it becomes the note's title.
      const text = lines.join("\n");
      if(navigator.share){
        try{ await navigator.share({ text }); }catch(e){ /* closed the share sheet */ }
        return;
      }
      try{ await navigator.clipboard.writeText(text); alert("Copied. Paste it into your notes."); }
      catch(e){ alert("Could not copy automatically. Use Email Office instead."); }
      return;
    }
    const body = encodeURIComponent(lines.join("\n"));
    // No default recipient - this used to hardcode one specific email
    // address for every company using CUB, which is wrong for a multi-
    // tenant app. Left blank so whoever clicks "Email" picks the right
    // recipient themselves in their own mail client.
    window.location.href = `mailto:?subject=${subject}&body=${body}`;
  }

  // Never falls back to the logged-in account's raw email - that ended up
  // showing a personal email address in client-facing print/email output
  // whenever no display name was set on the account. Falls back to a
  // generic label instead.
  const salesRep = user?.user_metadata?.full_name || "Field Rep";

  // crew_notes not stored in DB yet — show empty
  const crewNotes = project?.crew_notes
  ? (typeof project.crew_notes === "string"
      ? JSON.parse(project.crew_notes)
      : project.crew_notes)
  : {};

  if(loading) return (
    <div style={{padding:40,textAlign:"center",fontFamily:"system-ui",color:"#64748b"}}>
      Loading…
    </div>
  );
  if(!project) return (
    <div style={{padding:40,textAlign:"center",fontFamily:"system-ui",color:"#ef4444"}}>
      <div>Project not found.</div>
      <div style={{fontSize:11,color:"#94a3b8",marginTop:4}}>ID: {projectId}</div>
      <button onClick={()=>navigate(-1)}
        style={{marginTop:12,color:"#0f172a",cursor:"pointer",
          border:"1px solid #e2e8f0",padding:"6px 14px",borderRadius:6}}>
        ← Go back
      </button>
    </div>
  );

  return (
    <div style={{fontFamily:"system-ui,sans-serif",background:"#f4f5f7",minHeight:"100vh"}}>

      {/* action bar */}
      <div className="no-print" style={{
        background:"#0f172a",padding:"10px 16px",
        display:"flex",justifyContent:"space-between",alignItems:"center",
        position:"sticky",top:0,zIndex:100,gap:8,
      }}>
        <button onClick={()=>navigate(-1)}
          style={{background:"none",border:"1px solid #475569",color:"#94a3b8",
            padding:"6px 12px",borderRadius:6,cursor:"pointer",fontSize:12}}>
          ← Back
        </button>
        <span style={{color:"white",fontWeight:700,fontSize:14,flex:1,textAlign:"center"}}>
          Field Report
        </span>
        <div style={{display:"flex",gap:8}}>
          <button onClick={()=>sendEmail()}
            style={{background:"#3b82f6",border:"none",color:"white",
              padding:"8px 14px",borderRadius:6,cursor:"pointer",
              fontSize:12,fontWeight:700}}>
            📧 Email Office
          </button>
          <button onClick={()=>sendEmail("notes")} title="Send a copy to Notes (or any app) - does not change the status"
            style={{background:"#fff",border:"1px solid #cbd5e1",color:"#0f172a",
              padding:"8px 12px",borderRadius:6,cursor:"pointer",fontSize:13}}>
            📝
          </button>
          <button onClick={()=>window.print()}
            style={{background:"#f97316",border:"none",color:"white",
              padding:"8px 14px",borderRadius:6,cursor:"pointer",
              fontSize:12,fontWeight:700}}>
            🖨 Print
          </button>
        </div>
      </div>

      {/* optional items editor */}
      <div className="no-print" style={{maxWidth:700,margin:"10px auto",padding:"0 12px"}}>
        <div style={{background:"white",borderRadius:10,padding:"10px 14px",
            border:"1px solid #e2e8f0",marginBottom:8}}>
          <div style={{display:"flex",justifyContent:"space-between",
              alignItems:"center",marginBottom:6}}>
            <span style={{fontSize:12,fontWeight:700,color:"#0f172a"}}>
              Optional items
            </span>
            <button onClick={()=>setOptions(p=>[...p,{id:Date.now(),label:"",description:""}])}
              style={{background:"#0f172a",border:"none",color:"white",
                padding:"4px 10px",borderRadius:5,cursor:"pointer",fontSize:11}}>
              + Add
            </button>
          </div>
          {options.length===0 && (
            <div style={{fontSize:11,color:"#94a3b8",textAlign:"center",padding:"4px 0"}}>
              No optional items — tap "+ Add" to include alternatives
            </div>
          )}
          {options.map((o,i)=>(
            <div key={o.id} style={{display:"flex",gap:6,marginBottom:5,alignItems:"center"}}>
              <input placeholder="Label (e.g. Optional - Roof edge)"
                value={o.label} onChange={e=>setOptions(p=>p.map((x,j)=>j===i?{...x,label:e.target.value}:x))}
                style={{flex:1,height:26,fontSize:11,border:"1px solid #e2e8f0",
                  borderRadius:5,padding:"0 8px"}} />
              <input placeholder="Description"
                value={o.description} onChange={e=>setOptions(p=>p.map((x,j)=>j===i?{...x,description:e.target.value}:x))}
                style={{flex:2,height:26,fontSize:11,border:"1px solid #e2e8f0",
                  borderRadius:5,padding:"0 8px"}} />
              <button onClick={()=>setOptions(p=>p.filter((_,j)=>j!==i))}
                style={{border:"none",background:"none",color:"#94a3b8",
                  cursor:"pointer",fontSize:16,padding:"0 4px"}}>✕</button>
            </div>
          ))}
        </div>
      </div>

      {/* PRINTABLE REPORT */}
      <div className="print-page" style={{maxWidth:700,margin:"0 auto",padding:"0 12px 40px"}}>
        <div style={{background:"white",padding:"28px 32px",boxSizing:"border-box"}}>

          {/* header */}
          <div style={{display:"flex",justifyContent:"space-between",
              alignItems:"flex-start",marginBottom:20,
              paddingBottom:16,borderBottom:"2px solid #0f172a"}}>
            <div>
              <div style={{fontWeight:900,fontSize:18,color:"#0f172a",marginBottom:2}}>
                {COMPANY.name}
              </div>
              <div style={{fontSize:10,color:"#64748b",lineHeight:1.6}}>
                {COMPANY.address}<br/>
                {COMPANY.phone} · {COMPANY.email}
              </div>
            </div>
            <div style={{textAlign:"right"}}>
              <div style={{fontSize:10,color:"#94a3b8",marginBottom:2}}>Field Estimate</div>
              <div style={{fontSize:16,fontWeight:800,color:"#0f172a"}}>
                #{String(projectId||"").slice(-6).toUpperCase()||projectId}
              </div>
              <div style={{fontSize:10,color:"#64748b",marginTop:2}}>
                {fmtDate()}
              </div>
              <div style={{fontSize:10,color:"#64748b"}}>
                Rep: {salesRep}
              </div>
            </div>
          </div>

          {/* job info — 2 columns */}
          <div style={{display:"flex",gap:24,marginBottom:20}}>
            {/* customer */}
            <div style={{flex:1,background:"#f8fafc",borderRadius:8,
                padding:"12px 14px",border:"1px solid #e2e8f0"}}>
              <div style={{fontSize:9,fontWeight:800,color:"#94a3b8",
                  textTransform:"uppercase",letterSpacing:0.5,marginBottom:8}}>
                Customer
              </div>
              <div style={{fontSize:13,fontWeight:700,color:"#0f172a",marginBottom:2}}>
                {lead?.name||"—"}
              </div>
              {lead?.phone && (
                <div style={{fontSize:12,color:"#374151",marginBottom:1}}>{lead.phone}</div>
              )}
              {lead?.company_name && (
                <div style={{fontSize:11,color:"#64748b",marginBottom:1}}>{lead.company_name}</div>
              )}
              {lead?.email && (
                <div style={{fontSize:10,color:"#94a3b8"}}>{lead.email}</div>
              )}
            </div>
            {/* job address + crew */}
            <div style={{flex:1,background:"#f8fafc",borderRadius:8,
                padding:"12px 14px",border:"1px solid #e2e8f0"}}>
              <div style={{fontSize:9,fontWeight:800,color:"#94a3b8",
                  textTransform:"uppercase",letterSpacing:0.5,marginBottom:8}}>
                Job Info
              </div>
              <div style={{fontSize:12,fontWeight:700,color:"#0f172a",marginBottom:4}}>
                {project.address||"—"}
              </div>
              <div style={{fontSize:10,color:"#64748b",lineHeight:1.8}}>
                {crewNotes.const_type && <div><b>Type:</b> {crewNotes.const_type}</div>}
                {crewNotes.fire_blocking && <div><b>Fire Blocking:</b> {crewNotes.fire_blocking}</div>}
                {crewNotes.ladder && <div><b>Ladder:</b> {crewNotes.ladder}</div>}
                {crewNotes.parking && <div><b>Parking:</b> {crewNotes.parking}</div>}
                {crewNotes.units && <div><b>Units:</b> {crewNotes.units}</div>}
                {crewNotes.extra_notes && <div style={{marginTop:2,fontStyle:"italic"}}>{crewNotes.extra_notes}</div>}
              </div>
            </div>
          </div>

          {/* scope — flat list, no floor separation, like field notes */}
          <div style={{marginBottom:20}}>
            <div style={{fontSize:9,fontWeight:800,color:"#94a3b8",
                textTransform:"uppercase",letterSpacing:0.5,marginBottom:10}}>
              Scope of Work
            </div>
            {areas.length===0 ? (
              <div style={{fontSize:12,color:"#94a3b8",fontStyle:"italic"}}>No areas recorded.</div>
            ) : (()=>{
              // group by floor + area_type + sqft
              // same floor+type+sqft = same area (combo = multiple rows with same sqft)
              const groupMap = {};
              const optLayerIds = optionalLayerInfo(areas).layerIds;
              areas.forEach(a=>{
                const fl = floors.find(f=>f.id===a.floor_id);
                const floorIdx = floors.findIndex(f=>f.id===a.floor_id);
                // key = floor + area_type + sqft (combos share same sqft)
                const key = (a.floor_id||"")+"||||"+(a.area_type||"")+"||||"+(a.sqft||0);
                // Skip optional areas - handled separately
                if(a.is_optional || optLayerIds.has(a.id)) return;
                if(!groupMap[key]) groupMap[key]={
                  area_type: a.area_type,
                  floor: fl,
                  floorOrder: floorIdx,
                  sqft: a.sqft||0,
                  deduct: a.deduct_sqft||0,
                  paint_sqft: a.paint_sqft||0,
                  materials: [],
                  segs: segments.filter(s=>s.area_id===a.id),
                  notes: a.note&&a.note.trim()?[{floor:fl?.name||"",text:a.note.trim()}]:[],
                };
                const g = groupMap[key];
                // add material if not duplicate
                const exists = g.materials.find(m=>
                  m.material===a.material&&m.r_value===a.r_value&&m.thickness_in===a.thickness_in);
                if(!exists) g.materials.push({
                  material: a.material||"",
                  thickness_in: a.thickness_in||"",
                  r_value: a.r_value||"",
                });
              });

              // Paint only ever applies over spray foam. If this area's
              // materials no longer include closed/open cell foam, any
              // paint_sqft still stored on it is stale leftover from
              // before the material was changed - drop it here so it
              // can't resurface in the printed report. Same rule as the
              // estimate editor and the text-summary grouping above.
              function hasFoam(materials){
                return materials.some(m=>{
                  const mm=(m.material||"").toLowerCase();
                  return mm.includes("closed")||mm.includes("open cell")||mm.includes("open-cell");
                });
              }
              Object.values(groupMap).forEach(g=>{
                if(!hasFoam(g.materials)) g.paint_sqft = 0;
              });

              // now merge same area_type+materials across floors
              const mergedMap = {};
              Object.values(groupMap).forEach(g=>{
                const matKey = g.materials.map(m=>m.material+m.thickness_in+m.r_value).sort().join("+");
                const key = g.area_type+"||||"+matKey;
               if(!mergedMap[key]) mergedMap[key]={
                  area_type: g.area_type,
                  floors: [],
                  floorOrder: g.floorOrder,
                  sqft: 0,
                  deduct: 0,
                  paint_sqft: 0,
                  materials: g.materials,
                  segs: [],
                  notes: [],
                };
                const mg = mergedMap[key];
                if(!mg.floors.find(f=>f?.id===g.floor?.id)) mg.floors.push(g.floor);
                if(g.floorOrder < mg.floorOrder) mg.floorOrder = g.floorOrder;
                mg.sqft += g.sqft;
                mg.deduct += Number(g.deduct)||0;
                mg.paint_sqft += g.paint_sqft||0;
                mg.segs = [...mg.segs, ...g.segs];
                mg.notes = [...mg.notes, ...g.notes];
              });

              const groups = Object.values(mergedMap).sort(scopeCompare);

              return groups.map((g,i)=>{
                const thick = g.materials[0]?.thickness_in||"";
                const isCombo = g.materials.length > 1;
                const floorLabel = g.floors
                  .sort((a,b)=>floors.findIndex(f=>f.id===a?.id)-floors.findIndex(f=>f.id===b?.id))
                  .map(f=>f?.name?.replace(" Floor",""))
                  .filter(Boolean).join(", ");

                // combo: "2x6 Combo: Closed Cell R15 + Open Cell R21"
                // single: "2x6 Open Cell R21"
                const matLabel = isCombo
                  ? [g.materials[0]?.thickness_in, "Combo:", g.materials.map(m=>
                      [m.material, formatRValue(m.r_value)].filter(Boolean).join(" ")
                    ).join(" + ")].filter(Boolean).join(" ")
                  : [g.materials[0]?.thickness_in, g.materials[0]?.material, formatRValue(g.materials[0]?.r_value)]
                      .filter(Boolean).join(" ");
                const measStr = g.segs.length>0
                  ? g.segs.map(s=>`${s.height}×${s.length}${s.qty>1?`×${s.qty}`:""}`).join("  ")
                  : "";

                return (
                  <div key={i} style={{
                    padding:"10px 12px",
                    background:i%2===0?"white":"#f8fafc",
                    border:"1px solid #e2e8f0",
                    borderTop: i===0?"1px solid #e2e8f0":"none",
                    borderRadius: i===0?"6px 6px 0 0" : i===groups.length-1?"0 0 6px 6px":"0",
                  }}>
                    <div style={{display:"flex",justifyContent:"space-between",
                        alignItems:"baseline",gap:8,flexWrap:"wrap"}}>
                      <div style={{flex:1,minWidth:0}}>
                        <span style={{fontSize:12,fontWeight:700,color:"#0f172a"}}>
                          {floorLabel} {g.area_type}
                        </span>
                        <span style={{fontSize:11,color:"#374151",marginLeft:6}}>
                          {matLabel}
                        </span>
                      </div>
                      {g.sqft>0 && (
                        <span style={{fontSize:12,fontWeight:700,color:"#0f172a",flexShrink:0}}>
                          {fmt(g.sqft)} ft²
                        </span>
                      )}
                    </div>
                    {measStr && (
                      <div style={{fontSize:10,color:"#64748b",marginTop:3,
                          paddingLeft:4,letterSpacing:0.2}}>
                        {measStr}
                        {g.deduct>0 && <span style={{color:"#ef4444",fontWeight:700,marginLeft:6}}>−{fmt(g.deduct)} ft² deducted</span>}
                      </div>
                    )}
                    {g.notes && g.notes.length>0 && (()=>{
                      // Merge identical notes across floors into one line
                      // (three floors that all say "Bathroom only" show as
                      // one line instead of three) - but only when the text
                      // matches EXACTLY. Differently-worded notes (even if
                      // they might mean the same thing) stay on their own
                      // line rather than risk conflating two different
                      // instructions from the field.
                      const byText = {};
                      g.notes.forEach(n=>{
                        if(!byText[n.text]) byText[n.text] = { text:n.text, floors:[] };
                        if(n.floor) byText[n.text].floors.push(n.floor);
                      });
                      return Object.values(byText).map((n,ni)=>(
                        <div key={ni} style={{fontSize:10,color:"#b45309",fontStyle:"italic",marginTop:3,paddingLeft:4}}>
                          📝 {g.floors.length>1&&n.floors.length>0?`${n.floors.join(", ")}: `:""}{n.text}
                        </div>
                      ));
                    })()}
                    {g.paint_sqft>0 && (
                      <div style={{fontSize:10,color:"#c2410c",marginTop:3,
                          paddingLeft:4,fontWeight:600}}>
                        🎨 Intumescent paint: {fmt(g.paint_sqft)} ft²
                      </div>
                    )}
                  </div>
                );
              });
            })()}
          </div>

          {/* ⭐ Optional areas as options */}
          {Object.keys(optGroupMapComputed).length>0 && (()=>{
            const optGroups = Object.values(optGroupMapComputed);
            return (
              <div style={{marginBottom:16}}>
                <div style={{fontSize:9,fontWeight:800,color:"#92400e",textTransform:"uppercase",
                    letterSpacing:0.5,marginBottom:8,background:"#fff7ed",
                    padding:"6px 12px",borderRadius:6,border:"1px solid #fed7aa"}}>
                  ⭐ Options (Customer Choice)
                </div>
                {optGroups.map((g,i)=>{
                  const floorLabel = g.floors
                    .sort((a,b)=>floors.findIndex(f=>f.id===a?.id)-floors.findIndex(f=>f.id===b?.id))
                    .map(f=>f?.name?.replace(" Floor","")).filter(Boolean).join(", ");
                  const matLabel = (g.materials.length>1?[g.materials[0]?.thickness_in,"Combo:",g.materials.map(ml=>[ml.material,formatRValue(ml.r_value)].filter(Boolean).join(" ")).join(" + ")].filter(Boolean).join(" "):[g.materials[0]?.thickness_in,g.materials[0]?.material,formatRValue(g.materials[0]?.r_value)].filter(Boolean).join(" "));
                  const measStr = g.segs.length>0 ? g.segs.map(s=>`${s.height}×${s.length}${s.qty>1?`×${s.qty}`:""}`).join("  ") : "";
                  const noteTexts = [...new Set(g.notes.map(n=>n.text))];
                  return (
                    <div key={i} style={{padding:"8px 12px",background:i%2===0?"#fffbeb":"white",
                        border:"1px solid #fde68a",borderTop:i===0?"1px solid #fde68a":"none",
                        borderRadius:i===0?"6px 6px 0 0":i===optGroups.length-1?"0 0 6px 6px":"0"}}>
                      <div style={{display:"flex",justifyContent:"space-between",flexWrap:"wrap",gap:4}}>
                        <div>
                          <span style={{fontSize:12,fontWeight:700,color:"#92400e"}}>{floorLabel?floorLabel+" — ":""}{g.area_type}</span>
                          <span style={{fontSize:11,color:"#374151",marginLeft:6}}>{matLabel}</span>
                        </div>
                        <span style={{fontSize:12,fontWeight:700,color:"#92400e"}}>{fmt(g.sqft)} ft²</span>
                      </div>
                      {measStr && (
                        <div style={{fontSize:10,color:"#64748b",marginTop:3,paddingLeft:4,letterSpacing:0.2}}>
                          {measStr}
                          {g.deduct>0 && <span style={{color:"#ef4444",fontWeight:700,marginLeft:6}}>−{fmt(g.deduct)} ft² deducted</span>}
                        </div>
                      )}
                      {!measStr && g.deduct>0 && <div style={{fontSize:10,color:"#ef4444",fontWeight:700,marginTop:3,paddingLeft:4}}>−{fmt(g.deduct)} ft² deducted</div>}
                      {noteTexts.map((t,ni)=>(
                        <div key={ni} style={{fontSize:10,color:"#b45309",fontStyle:"italic",marginTop:3,paddingLeft:4}}>📝 {t}</div>
                      ))}
                      {g.paint_sqft>0 && (
                        <div style={{fontSize:10,color:"#c2410c",marginTop:3,paddingLeft:4,fontWeight:600}}>🎨 Intumescent paint: {fmt(g.paint_sqft)} ft²</div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })()}

          {/* sub-options from areas */}
          {(()=>{
            const subOpts = areas.filter(a=>a.area_type&&a.sqft>0).flatMap(a=>{
              try{
                const opts = Array.isArray(a.options)?a.options:(typeof a.options==="string"?JSON.parse(a.options||"[]"):[]);
                return (opts||[]).filter(o=>o.material||o.label).map((o,oi)=>({...o,_area:a,_oi:oi}));
              }catch(e){ return []; }
            });
            if(!subOpts.length) return null;

            // Merge the same sub-option (same label + material spec + note)
            // across floors into one line with a combined sqft total,
            // instead of listing each floor's copy separately with its own
            // number - same approach as the sections above. Only merges
            // when the note text ALSO matches exactly, so a note that
            // differs per floor keeps that entry on its own line rather
            // than risk hiding a floor-specific instruction behind a
            // merged total.
            const merged = {};
            subOpts.forEach(o=>{
              const fl = floors.find(f=>f.id===o._area.floor_id);
              const optMls=(o.mat_lines||[]).length>0?o.mat_lines:[{material:o.material||"",thickness_in:o.thickness_in||o._area?.thickness_in||"",r_value:o.r_value||o._area?.r_value||""}];
              const matKey = optMls.map(ml=>(ml.material||"")+(ml.thickness_in||"")+(ml.r_value||"")).sort().join("+");
              const key = (o.label||"")+"||||"+(o._area.area_type||"")+"||||"+matKey+"||||"+(o.note||"");
              if(!merged[key]) merged[key] = { label:o.label, area_type:o._area.area_type, optMls, note:o.note, sqft:0, floors:[] };
              merged[key].sqft += Number(o._area.sqft)||0;
              if(fl && !merged[key].floors.find(f=>f?.id===fl.id)) merged[key].floors.push(fl);
            });
            const mergedOpts = Object.values(merged).sort(scopeCompare);

            return (
              <div style={{marginBottom:16}}>
                <div style={{fontSize:9,fontWeight:800,color:"#92400e",textTransform:"uppercase",
                    letterSpacing:0.5,marginBottom:8,background:"#fff7ed",
                    padding:"6px 12px",borderRadius:6,border:"1px solid #fed7aa"}}>
                  ⚡ Sub-Options (Price Separately)
                </div>
                {mergedOpts.map((o,i)=>{
                  const floorLabel = o.floors
                    .sort((a,b)=>floors.findIndex(f=>f.id===a?.id)-floors.findIndex(f=>f.id===b?.id))
                    .map(f=>f?.name?.replace(" Floor","")).filter(Boolean).join(", ");
                  const matLabel=(o.optMls.length>1?[o.optMls[0]?.thickness_in,"Combo:",o.optMls.map(ml=>[ml.material,formatRValue(ml.r_value)].filter(Boolean).join(" ")).join(" + ")].filter(Boolean).join(" "):[o.optMls[0]?.thickness_in,o.optMls[0]?.material,formatRValue(o.optMls[0]?.r_value)].filter(Boolean).join(" "));
                  const optTotalR = o.optMls.reduce((sum,ml)=>{
                    const r = parseInt((ml.r_value||"").replace(/\D/g,""))||0;
                    return sum+r;
                  },0);
                  return (
                    <div key={i} style={{padding:"8px 12px",background:i%2===0?"#fffbeb":"white",
                        border:"1px solid #fde68a",borderTop:i===0?"1px solid #fde68a":"none",
                        borderRadius:i===0?"6px 6px 0 0":i===mergedOpts.length-1?"0 0 6px 6px":"0"}}>
                      <div style={{display:"flex",justifyContent:"space-between",flexWrap:"wrap",gap:4}}>
                        <div>
                          <span style={{fontSize:13,fontWeight:800,color:"#92400e"}}>{o.label}</span>
                          <span style={{fontSize:11,color:"#374151",marginLeft:6}}>— {floorLabel} — {o.area_type}</span>
                          <div style={{fontSize:10,color:"#64748b"}}>{matLabel}{optTotalR>0&&<span style={{color:"#059669",fontWeight:700,marginLeft:6}}>Total R{optTotalR}</span>}</div>
                          {o.note&&<div style={{fontSize:10,color:"#b45309",fontStyle:"italic"}}>📝 {o.note}</div>}
                        </div>
                        <span style={{fontSize:12,fontWeight:700,color:"#92400e"}}>{fmt(o.sqft)} ft²</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })()}

                    {/* notes box */}
          <div style={{border:"1px solid #e2e8f0",borderRadius:6,
              padding:"10px 14px",marginBottom:20,minHeight:60}}>
            <div style={{fontSize:9,fontWeight:800,color:"#94a3b8",
                textTransform:"uppercase",letterSpacing:0.5,marginBottom:4}}>
              Office Notes / Pricing
            </div>
            <div style={{fontSize:10,color:"#cbd5e1",fontStyle:"italic"}}>
              (to be completed by office)
            </div>
          </div>

          {/* footer */}
          <div style={{borderTop:"1px solid #e2e8f0",paddingTop:10,
              display:"flex",justifyContent:"space-between",
              fontSize:9,color:"#94a3b8"}}>
            <span>{COMPANY.address} · {COMPANY.phone}</span>
            <span>Field estimate prepared by {salesRep} · {fmtDate()}</span>
          </div>
        </div>
      </div>

      <style>{`
        @media print {
          .no-print { display: none !important; }
          body { background: white !important; margin: 0; }
          .print-page { max-width:100%!important; padding:0!important; margin:0!important; }
          .print-page > div { padding: 16px 20px !important; }
        }
      `}</style>
    </div>
  );
}
