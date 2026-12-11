import { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useSearchParams, useNavigate, useParams } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { flushQueue } from "../utils/offlineQueue";
import { logEvent as sharedLogEvent } from "../utils/debugLog";
import DebugLogButton from "../components/DebugLogButton";
import { useAuth } from "../context/AuthContext";
import AddressInput from "./AddressInput";
import VoiceAreaCapture from "../components/VoiceAreaCapture";
import { sortFloors, makeScopeCompare } from "../lib/floorSort";
import { getMyCompany } from "../lib/myCompany";
import { loadFormDraft, saveFormDraft, clearFormDraft } from "../lib/formDraft";
import { isFreshLoad } from "../utils/freshLoad";
import { isOpenBPStatus } from "../lib/bpStatus";
import { mergeBPAreas, pickBPTarget } from "../lib/bpPush";

const C = {
  bg: "#f4f5f7", white: "#fff", ink: "#0f172a",
  muted: "#64748b", faint: "#94a3b8",
  border: "#e2e8f0", green: "#059669",
  greenBg: "#f0fdf4", chip: "#f1f5f9",
};
const I = {
  height: 22, fontSize: 11, borderRadius: 4, border: `1px solid ${C.border}`,
  background: C.white, padding: "0 5px", width: "100%",
  boxSizing: "border-box", color: C.ink, outline: "none",
  MozAppearance: "textfield",
};
const noArrow = { WebkitAppearance:"none", MozAppearance:"textfield" };
const S = {
  height: 22, fontSize: 11, borderRadius: 4, border: `1px solid ${C.border}`,
  background: C.white, padding: "0 3px", width: "100%",
  boxSizing: "border-box", color: C.ink,
};
const Btn = {
  height: 22, fontSize: 11, borderRadius: 4, border: `1px solid ${C.border}`,
  background: C.white, padding: "0 7px", cursor: "pointer", color: C.ink,
  whiteSpace: "nowrap", display: "inline-flex", alignItems: "center",
};
const BtnD = {
  height: 22, fontSize: 11, borderRadius: 4, border: "none",
  background: C.ink, padding: "0 7px", cursor: "pointer", color: "#fff",
  whiteSpace: "nowrap", fontWeight: 600, display: "inline-flex", alignItems: "center",
};
const CARD_BLUE = {
  background: "#eff6ff", borderRadius: 8, padding: "7px 9px",
  border: `1.5px solid #93c5fd`, marginBottom: 5,
};
const CARD_ORANGE = {
  background: "#fff7ed", borderRadius: 8, padding: "7px 9px",
  border: `1.5px solid #fed7aa`, marginBottom: 5,
};

function fmt(n) {
  return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 });
}

// Display-only formatting: "R-30" -> "R30". Only strips the dash for how
// it's SHOWN (estimate panel, print report, email) - the actual stored
// value and dropdown options keep the dash internally, so existing saved
// jobs and the Settings-driven R-value list keep working exactly the same.
function formatRValue(v) {
  return (v || "").replace(/-/g, "");
}

// ── Offline customer creation ────────────────────────────────────────────
// A customer typed in with no signal can't get a real database id yet, so
// it's kept here (under a "local_..." id) until a connection is available
// to actually insert it - then resolvePendingCustomerIfNeeded() swaps the
// local id for the real one everywhere it was used (selectedLeadId, the
// leads list, and the project row about to be saved). Stored in
// localStorage (not just React state) so it survives the app being closed
// and reopened before signal returns.
const PENDING_CUSTOMERS_KEY = "pending_offline_customers";
function loadPendingCustomers(){
  try{ return JSON.parse(localStorage.getItem(PENDING_CUSTOMERS_KEY)||"{}"); }
  catch(e){ return {}; }
}
function savePendingCustomers(map){
  try{ localStorage.setItem(PENDING_CUSTOMERS_KEY, JSON.stringify(map)); }catch(e){}
}
function isPendingLeadId(id){ return typeof id==="string" && id.startsWith("local_"); }
// Merges any still-unsynced offline customers into a DB-sourced leads list
// so they keep showing up to search/select (and don't get silently wiped
// out) even after loadLeads() re-fetches from the server, or after the app
// is closed and reopened before they've synced.
function mergeInPendingLeads(dbLeads){
  try{
    const pending = loadPendingCustomers();
    const synthetic = Object.entries(pending).map(([localId,form])=>({
      id:localId, name:form.name||"", phone:form.phone||"", company_name:form.company_name||"",
      email:form.email||"", address:form.address||"", _pendingOffline:true,
    }));
    return [...synthetic, ...(dbLeads||[])];
  }catch(e){ return dbLeads||[]; }
}

const DEFAULT_FLOORS = ["Attic","3rd","2nd","1st","Basement","Crawlspace"];
// Floor ordering now lives in src/lib/floorSort.js (imported above) so every
// trade shares the exact same rule instead of keeping its own copy that can
// drift out of sync.
// Single stable slot for "a brand-new job that doesn't have a customer or
// address attached yet." Normal drafts are keyed by leadId+address so a
// resume link can find the right one, but that means nothing gets saved
// until a customer exists - which loses work for anyone who fills in
// floors/areas/job info first and picks the customer or types the address
// last. This key is address/customer-independent so it can autosave from
// the very first keystroke, then gets migrated into the real per-customer
// draft (or cleared) as soon as a customer is actually attached.
const ANON_DRAFT_KEY = "draft_estimate_anon_inprogress";
const AREA_TYPES = [
  "Roof Rafter w/ Strapping","Roof Rafter behind knee walls","Floor",
  "Exterior Wall","Demising Wall","Rim Joist","Concrete Wall",
  "Ceiling","Interior Walls","Fire Blocking","Other",
];
const THICK_OPTS = ["2x3","2x4","2x6","2x8","2x10","2x12","I-joist 14in","I-joist 16in","I-joist 18in"];
const THICK_MAP  = { "2x4":3.5,"2x6":5.5,"2x8":7.25,"2x10":9.25,"2x12":11.25,"I-joist":11.875 };
const R_VALS     = ["R-11","R-13","R-15","R-19","R-21","R-28","R-30","R-38","R-49","R-60"];
function loadCustomList(key, defaults) {
  try {
    const stored = JSON.parse(localStorage.getItem(key)||"[]");
    return [...new Set([...defaults, ...stored])];
  } catch(e){ return defaults; }
}
function saveCustomListItem(key, value) {
  try {
    const stored = JSON.parse(localStorage.getItem(key)||"[]");
    if(!stored.includes(value)){
      stored.push(value);
      localStorage.setItem(key, JSON.stringify(stored));
    }
  } catch(e){}
}
const OC_OPTS    = ['3"cc','7"oc','8"oc','12"oc','16"oc','24"oc','open cell'];
const CONST_TYPES = ["New Construction","Remodeling","Addition","Existing Construction","Renovation","Commercial","Other"];
const LADDER_OPTS = ["5ft","7ft","10ft","12ft","16ft","20ft","Lift","No ladder needed"];

// Scope-of-work print/panel ordering - roughly "most structurally important
// first" rather than floor order, so someone scanning the report sees the
// big-picture items (roof, exterior walls) before the smaller ones. Matches
// by keyword against the area_type text since custom/typed-in area types
// ("Demising and Corridor", "Basement — Elevator") need to sort sensibly too.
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

function parseRValueNumber(rValue){
  if(!rValue) return 0;
  const m = String(rValue).match(/(\d+(\.\d+)?)/);
  return m ? parseFloat(m[1]) : 0;
}

function calcArea(sqft, thick, mat, rValue, variantMap) {
  if (!sqft || !mat) return { qty:0, unit:"-", line_total:0, unit_price:0 };
  // Per-R-value product lookup (new system) — find the best product for this R-value
  if(mat.allProducts?.length>0 && rValue){
    const rStr = String(rValue).toLowerCase().replace(/[^0-9.]/g,"");
    const rMatch = mat.allProducts.find(p=>p.is_active && p.r_value &&
      String(p.r_value).toLowerCase().replace(/[^0-9.]/g,"")===rStr);
    const prod = rMatch || mat.allProducts.find(p=>p.is_active&&!p.r_value) || mat.allProducts.find(p=>p.is_active);
    if(prod){
      const cost = Number(prod.cost_per_unit||0);
      const rpi = mat.r_per_inch||0;
      const t = (mat.unit==="board_ft"||mat.unit==="bag") && rpi>0
        ? parseRValueNumber(rValue)/rpi
        : (THICK_MAP[thick]||0);
      const u = mat.unit;
      const cov = Number(prod.coverage_factor||1);
      let q = u==="board_ft"?sqft*t : u==="bag"?Math.ceil((sqft*t)/cov) : sqft;
      q = Math.round(q);
      return { qty:q, unit:u, unit_price:cost, line_total:Math.round(q*cost*100)/100 };
    }
  }
  // Variant pricing (existing batt/rigid flat $/sqft per R-value)
  if(variantMap && mat.name){
    const variant = variantMap[`${mat.name}|${rValue||""}`.toLowerCase()];
    if(variant){
      const sellPrice = Number(variant.cost_per_sqft||0)*(1+Number(variant.markup_pct||0)/100);
      const q = Math.round(sqft);
      return { qty:q, unit:"sqft", unit_price:sellPrice, line_total:Math.round(sqft*sellPrice*100)/100 };
    }
  }
  const u = mat.unit, p = mat.price_per_unit || 0;
  const useRCalc = (mat.r_per_inch>0 && rValue);
  const t = useRCalc ? parseRValueNumber(rValue)/Number(mat.r_per_inch) : (THICK_MAP[thick] || 0);
  let q = u==="board_ft" ? sqft*t : u==="bag" ? Math.ceil((sqft*t)/(mat.coverage_factor||1)) : sqft;
  q = Math.round(q);
  return { qty:q, unit:u, unit_price:p, line_total:Math.round(q*p*100)/100 };
}


function CustomerSection({ leads, selectedLead, selectedLeadId, projectAddress,
    projectName, onSelect, onClear, onSaveNew, onUpdateCustomer, onAddressChange, onNameChange, isEditing, isLocked }) {
  const [query, setQuery]     = useState("");
  // A half-typed NEW customer survives switching apps / the page reloading.
  const [restored] = useState(()=> (selectedLead || isEditing) ? null : loadFormDraft("cub_new_customer_form_v1"));
  const [mode, setMode]       = useState(selectedLead ? "selected" : (restored?.mode==="new" ? "new" : "search"));
  const [saving, setSaving]   = useState(false);
  const [newStep, setNewStep] = useState(restored?.step||1);
  const [newForm, setNewForm] = useState(restored?.form||{ name:"", phone:"", company_name:"", email:"", address:"" });
  useEffect(()=>{
    if(mode==="new") saveFormDraft("cub_new_customer_form_v1",{mode,step:newStep,form:newForm});
    else clearFormDraft("cub_new_customer_form_v1");
  },[mode,newStep,newForm]);
  // Edit-the-existing-customer-record form - separate from "new customer"
  // above. Lets you fix/update a client's own info (name, phone, email,
  // company) right from inside the estimate, instead of having to leave
  // the job, go to Clients, find them, edit, and come back.
  const [editingCustomer, setEditingCustomer] = useState(false);
  const [editForm, setEditForm] = useState({ name:"", phone:"", email:"", company_name:"" });
  const [editSaving, setEditSaving] = useState(false);

  function openEditCustomer(){
    setEditForm({
      name: selectedLead?.name||"", phone: selectedLead?.phone||"",
      email: selectedLead?.email||"", company_name: selectedLead?.company_name||"",
    });
    setEditingCustomer(true);
  }
  async function saveEditCustomer(){
    if(!editForm.name.trim()){ alert("Name is required."); return; }
    setEditSaving(true);
    await onUpdateCustomer(selectedLead.id, editForm);
    setEditSaving(false);
    setEditingCustomer(false);
  }

  useEffect(()=>{
    if(selectedLead && mode==="search") setMode("selected");
  },[selectedLead]);

  function openNew() {
    setNewForm({ name:query||"", phone:"", company_name:"", email:"", address:"" });
    setNewStep(1); setMode("new");
  }
  function clear() {
    onClear(); setQuery("");
    setNewForm({ name:"", phone:"", company_name:"", email:"", address:"" });
    setMode("search");
  }
  const results = query.trim().length >= 1
    ? leads.filter(l=>
        (l.name||"").toLowerCase().includes(query.toLowerCase())||
        (l.phone||"").includes(query)
      ).sort((a,b)=>{
        const q=query.toLowerCase();
        const aS=(a.name||"").toLowerCase().startsWith(q);
        const bS=(b.name||"").toLowerCase().startsWith(q);
        if(aS&&!bS) return -1; if(!aS&&bS) return 1;
        return (a.name||"").localeCompare(b.name||"");
      }).slice(0,8)
    : [];

  function selectLead(lead) { onSelect(lead); setQuery(""); setMode("selected"); }

async function saveNew() {
  if (!newForm.name && !newForm.phone) return;

  // Duplicate check
  const phone = (newForm.phone||"").replace(/\D/g,"");
  const email = (newForm.email||"").toLowerCase().trim();
  const name = (newForm.name||"").toLowerCase().trim();

  // Compares the last 10 digits of each number (drops a leading "1" country
  // code either side) so formatting differences don't matter, but requires
  // an actual match - not just "one number happens to contain some other
  // number's digits somewhere in it", which was matching unrelated phone
  // numbers by pure coincidence the more customers existed.
  function last10(p){ return (p||"").replace(/\D/g,"").slice(-10); }
  const newLast10 = last10(newForm.phone);
  const phoneMatch = newLast10.length>=7 && leads.find(l=>{
    const existingLast10 = last10(l.phone);
    return existingLast10.length>=7 && existingLast10===newLast10;
  });
  const emailMatch = email && leads.find(l=>
    (l.email||"").toLowerCase().trim() === email
  );
  const nameMatch = name && leads.find(l=>
    (l.name||"").toLowerCase().trim() === name
  );

  if(phoneMatch){
    alert(`⚠️ "${phoneMatch.name}" already exists with this phone. Loading their profile.`);
    setNewForm({ name:"", phone:"", company_name:"", email:"", address:"" });
    setMode("selected");
    onSelect(phoneMatch);
    return;
  }
  if(emailMatch){
    alert(`⚠️ "${emailMatch.name}" already exists with this email. Loading their profile.`);
    setNewForm({ name:"", phone:"", company_name:"", email:"", address:"" });
    setMode("selected");
    onSelect(emailMatch);
    return;
  }
  if(nameMatch){
    const proceed = window.confirm(`⚠️ A customer named "${nameMatch.name}" already exists.\n\nAre you sure this is a different person?`);
    if(!proceed) return;
  }

  setSaving(true);
  await onSaveNew(newForm);
  setNewForm({ name:"", phone:"", company_name:"", email:"", address:"" });
  setMode("selected");
  setSaving(false);
}

  const nf = (k,v) => setNewForm(p=>({...p,[k]:v}));
  const TI = { ...I, fontSize:12, height:26 };

  return (
    <div style={{...CARD_BLUE, marginBottom:5}}>
      {/* SELECTED */}
      {mode==="selected" && selectedLead && !editingCustomer && (
        <div>
          <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:4 }}>
            <div style={{ fontSize:11, lineHeight:1.5, flex:1, minWidth:0 }}>
              <span style={{ fontWeight:700 }}>{selectedLead.name}</span>
              {selectedLead._pendingOffline && (
                <span title="Created offline - will sync to the server once you're back online"
                  style={{ color:"#b45309", background:"#fffbeb", border:"1px solid #fde68a", borderRadius:8, fontSize:9, fontWeight:700, padding:"1px 6px", marginLeft:6 }}>
                  ⏳ Not synced yet
                </span>
              )}
              {selectedLead.phone && <span style={{ color:C.muted, fontSize:10, marginLeft:6 }}>{selectedLead.phone}</span>}
              {selectedLead.company_name && <span style={{ color:C.muted, fontSize:10, marginLeft:6 }}>· {selectedLead.company_name}</span>}
              {selectedLead.email && <div style={{ color:C.faint, fontSize:10 }}>{selectedLead.email}</div>}
            </div>
            <div style={{ display:"flex", alignItems:"center", flexShrink:0 }}>
              {!isLocked && <button onClick={openEditCustomer} title="Edit this customer's info"
                style={{ border:"none", background:"none", color:C.muted, fontSize:12, cursor:"pointer", padding:"0 6px" }}>✏️</button>}
              <button onClick={clear} style={{ border:"none", background:"none", color:C.faint, fontSize:13, cursor:"pointer", padding:"0 4px" }}>✕</button>
            </div>
          </div>
          {isLocked ? (
            <div style={{...TI, width:"100%", background:"#f1f5f9", color:"#64748b", cursor:"not-allowed", padding:"5px 8px", borderRadius:6, fontSize:12}}>
              📍 {projectAddress}
            </div>
          ) : (
            <AddressInput style={{...TI, width:"100%"}}
              placeholder="Job address for this project…"
              value={projectAddress} onChange={onAddressChange} />
          )}
        </div>
      )}

      {/* EDIT EXISTING CUSTOMER */}
      {mode==="selected" && selectedLead && editingCustomer && (
        <div>
          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:6 }}>
            <span style={{ fontSize:10, fontWeight:700, color:C.muted, textTransform:"uppercase", letterSpacing:0.4 }}>Edit customer</span>
            <button onClick={()=>setEditingCustomer(false)} style={{ border:"none", background:"none", color:C.faint, fontSize:16, cursor:"pointer", padding:0, lineHeight:1 }}>✕</button>
          </div>
          <input style={{...TI, width:"100%", marginBottom:5}} placeholder="Full name *" value={editForm.name} onChange={e=>setEditForm(p=>({...p,name:e.target.value}))} />
          <input style={{...TI, width:"100%", marginBottom:5}} placeholder="Phone number" value={editForm.phone} onChange={e=>setEditForm(p=>({...p,phone:e.target.value}))} />
          <input style={{...TI, width:"100%", marginBottom:5}} placeholder="Email" value={editForm.email} onChange={e=>setEditForm(p=>({...p,email:e.target.value}))} />
          <input style={{...TI, width:"100%", marginBottom:8}} placeholder="Company name" value={editForm.company_name} onChange={e=>setEditForm(p=>({...p,company_name:e.target.value}))} />
          <div style={{display:"flex",gap:6}}>
            <button onClick={()=>setEditingCustomer(false)} style={{ ...BtnD, flex:1, justifyContent:"center", height:32, fontSize:12, background:C.white, color:C.muted, border:`1px solid ${C.border}` }}>Cancel</button>
            <button onClick={saveEditCustomer} disabled={editSaving||!editForm.name.trim()}
              style={{ ...BtnD, flex:2, justifyContent:"center", height:32, fontSize:12, opacity:(editSaving||!editForm.name.trim())?0.4:1 }}>
              {editSaving?"Saving…":"Save changes"}
            </button>
          </div>
        </div>
      )}

      {/* SEARCH */}
      {mode==="search" && (
        <div>
          <div style={{ display:"flex", gap:4, marginBottom:results.length||query?4:0 }}>
            <input style={{ ...TI, flex:1 }} placeholder="Search customer by name or phone…"
              value={query} onChange={e=>setQuery(e.target.value)} />
            <button onClick={openNew} style={{ ...BtnD, fontSize:11, height:26, padding:"0 10px", flexShrink:0 }}>+ New</button>
          </div>
          {results.length>0 && (
            <div style={{ border:`1px solid ${C.border}`, borderRadius:6, overflow:"hidden", marginBottom:4 }}>
              {results.map((l,i)=>(
                <div key={l.id} onClick={()=>selectLead(l)}
                  style={{ display:"flex", justifyContent:"space-between", alignItems:"center",
                    padding:"8px 10px", cursor:"pointer", fontSize:12,
                    background:i%2===0?C.white:"#fafbfc",
                    borderBottom:i<results.length-1?`1px solid ${C.border}`:"none", minHeight:40 }}>
                  <div>
                    <div style={{ fontWeight:600 }}>{l.name}{l._pendingOffline && <span style={{color:"#b45309",fontSize:9,fontWeight:700,marginLeft:5}}>⏳ not synced</span>}</div>
                    {l.company_name && <div style={{ color:C.muted, fontSize:10 }}>{l.company_name}</div>}
                  </div>
                  <span style={{ color:C.faint, fontSize:11 }}>{l.phone}</span>
                </div>
              ))}
            </div>
          )}
          {query.trim().length>=2 && results.length===0 && (
            <div style={{ fontSize:11, color:C.faint, marginBottom:4, padding:"6px 0", textAlign:"center" }}>
              No match — <button onClick={openNew} style={{ border:"none", background:"none", color:C.green, cursor:"pointer", fontSize:11, padding:0, fontWeight:700 }}>Register new</button>
            </div>
          )}
          {!query && (
            <div style={{ display:"flex", gap:4, marginTop:2 }}>
              <input style={{...TI, flex:1}} placeholder="Customer"
                value={projectName} onChange={e=>onNameChange(e.target.value)} />
              {!isLocked && <AddressInput style={{...TI, flex:2}}
                placeholder="Job address" value={projectAddress} onChange={onAddressChange} />}
            </div>
          )}
        </div>
      )}

      {/* NEW CUSTOMER */}
      {mode==="new" && (
        <div>
          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:6 }}>
            <span style={{ fontSize:10, fontWeight:700, color:C.muted, textTransform:"uppercase", letterSpacing:0.4 }}>New customer</span>
            <button onClick={()=>setMode("search")} style={{ border:"none", background:"none", color:C.faint, fontSize:16, cursor:"pointer", padding:0, lineHeight:1 }}>✕</button>
          </div>

          {/* Paste & Parse */}
          <textarea
              placeholder="📋 Paste customer info here to auto-fill (name, phone, email, company, address)…"
              rows={2}
              style={{...TI, width:"100%", marginBottom:6, height:"auto", padding:"6px 8px", resize:"none", fontFamily:"inherit"}}
              onChange={e=>{
                const text = e.target.value;
                if(!text.trim()) return;
                const parts = text.split(/[\n\-,;|]+/).map(s=>s.trim()).filter(Boolean);
                const emailMatch = text.match(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
                const phoneMatch = text.match(/\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/);
                const addrMatch = text.match(/\d+\s+\w[\w\s]+(?:st|ave|rd|blvd|dr|ln|ct|way|pl|street|avenue|road|drive|lane|court|boulevard)\b[^]*/i);
                const extracted = {};
                if(emailMatch) extracted.email = emailMatch[0];
                if(phoneMatch) extracted.phone = phoneMatch[0];
                if(addrMatch) extracted.address = addrMatch[0].split(/[\n\-]/)[0].trim();
                const remaining = parts.filter(l=>
                  !l.match(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i) &&
                  !l.match(/\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/) &&
                  !(addrMatch && l.includes(addrMatch[0].split(" ")[0]))
                );
                if(remaining[0]) extracted.name = remaining[0];
                if(remaining[1]) extracted.company_name = remaining[1];
                setNewForm(p=>({...p,...extracted}));
                e.target.value="";
              }}
            />

          {/* All fields */}
          <input style={{...TI, width:"100%", marginBottom:5}} placeholder="Full name *" value={newForm.name} onChange={e=>nf("name",e.target.value)} />
          <input style={{...TI, width:"100%", marginBottom:5}} placeholder="Phone number" value={newForm.phone} onChange={e=>nf("phone",e.target.value)} />
          <input style={{...TI, width:"100%", marginBottom:5}} placeholder="Email" value={newForm.email} onChange={e=>nf("email",e.target.value)} />
          <input style={{...TI, width:"100%", marginBottom:5}} placeholder="Company name" value={newForm.company_name} onChange={e=>nf("company_name",e.target.value)} />
          <AddressInput style={{...TI, width:"100%", marginBottom:8}}
            placeholder="Address" value={newForm.address} onChange={v=>nf("address",v)} />

          <button onClick={saveNew} disabled={saving||(!newForm.name&&!newForm.phone)}
            style={{ ...BtnD, width:"100%", justifyContent:"center", height:34, fontSize:13,
              opacity:(saving||(!newForm.name&&!newForm.phone))?0.4:1 }}>
            {saving?"Saving…":"Save customer"}
          </button>
        </div>
      )}
    </div>
  );
}

// ── AreaRow ───────────────────────────────────────────────────────────────────
// A dropdown that always ends with "✏️ Other": choosing it turns the field into a
// text box; whatever is typed is used (and remembered through onSaveNew).
function OtherSelect({ value, options, placeholder, onChange, onSaveNew, style, extra }) {
  const [typing,setTyping] = useState(false);
  const [draft,setDraft]   = useState("");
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

function AreaRow({ area, matTypesLive, materials, materialMap, variantMap, onChange, onDelete, onMove, onCopy, floors, activeFloor, saveOptionsOnly, onMaterialAdded, baseAreaTypes, onSaveCustomAreaType, onSaveCustomThickOpt, onSaveCustomRVal, dbThickOpts, dbRVals }) {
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
  const [overrideOpen, setOverrideOpen] = useState(!!area.price_override);
  const [movingTo, setMovingTo] = useState(false);

  useEffect(()=>{
    if(area._collapsed) setExpanded(false);
  },[area._collapsed]);

  const areaOptions = area.options||[];

  const XS = {
    height:30, fontSize:12, borderRadius:5, border:`1px solid ${C.border}`,
    background:C.white, padding:"0 4px", boxSizing:"border-box", color:C.ink,
    minWidth:0, width:"100%",
  };
  const GS = {
    height:28, fontSize:12, border:"none", background:"transparent",
    padding:"0 2px", boxSizing:"border-box", color:C.ink,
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
  return Math.max(0,Math.round(raw-d));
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

  const isOverridden = area.price_override && Number(area.price_override)>0;
  const totalCost = isOverridden
    ? Math.round(computedSqft*Number(area.price_override)*100)/100
    : matLines.reduce((sum, ml) => {
        const mat = materialMap ? materialMap[ml.material] : materials.find(m=>m.name===ml.material);
        return sum + calcArea(computedSqft, ml.thickness_in, mat, ml.r_value, variantMap).line_total;
      }, 0);

  const firstMat = matLines[0].material;
  const isComplete = !!(area.area_type && firstMat && firstMat !== "__custom_mat__" && area.sqft > 0);

  function commitMeasurement() {
    const h = parseFloat(area.mh) || 0;
    const l = parseFloat(area.ml) || 0;
    const q = parseFloat(area.mq) || 1;
    if (!h || !l) return;
    const sqft = Math.round(h * l * q * 100) / 100;
    const meas = [...(area.measurements||[]), { h, l, q, sqft }];
    const d = parseFloat(area.deduct_sqft) || 0;
    const total = Math.max(0, Math.round(meas.reduce((s,m)=>s+m.sqft,0) - d));
    onChange("measurements", meas);
    onChange("sqft", total);
    onChange("mh", ""); onChange("ml", ""); onChange("mq", "1");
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
    onChange("sqft", Math.max(0, Math.round(meas.reduce((s,m)=>s+m.sqft,0)-d)));
  }

  async function saveCustomMaterial(val, idx=0) {
    if(!val) return;
    updateMatLine(idx, "material", val);
    return registerMaterial(val);
  }
  // Saves a typed-in material to the company's list (so it is offered next time)
  // without touching any line of this card - used by the Options section too.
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
      // The material dropdown is fed by the Settings material list (material_types),
      // so a new material must be added THERE too, otherwise it is saved but never
      // shows up in the list for the next estimate.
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
          style={{ fontSize:11, fontWeight:700, color:C.ink, flex:1, cursor:"pointer" }}>
          {area.is_optional&&<span style={{color:"#f59e0b",marginRight:4}}>⭐</span>}
          {area.area_type||"—"}
        </span>
        <div onClick={()=>{ setExpanded(true); onChange("_collapsed",false); }}
          style={{ display:"flex", alignItems:"center", gap:6, cursor:"pointer" }}>
          {isOverridden && <span style={{fontSize:9,color:"#7c3aed",fontWeight:700}}>✏️ custom</span>}
          <span style={{ fontSize:11, fontWeight:700, color:"#059669" }}>${fmt(totalCost)}</span>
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
        <div key={i} style={{ fontSize:10, color:C.muted, lineHeight:1.6 }}>
          {[ml.material, ml.thickness_in, formatRValue(ml.r_value), ml.oc].filter(Boolean).join(" · ")}
          {i===0 && (
            <span style={{ marginLeft:6, color:C.faint }}>
              {fmt(computedSqft)} ft²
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
            <div style={{fontSize:13,fontWeight:800,color:C.ink,marginBottom:2}}>Copy "{area.area_type}"</div>
            <div style={{fontSize:11,color:C.muted,marginBottom:10}}>Same material, thickness &amp; R-value — just fill in measurements on the floors you pick.</div>
            {floors.filter(f=>f!==activeFloor).map(f=>(
              <label key={f} style={{display:"flex",alignItems:"center",gap:8,fontSize:13,color:C.ink,padding:"6px 2px",cursor:"pointer",borderBottom:`1px solid ${C.border}`}}>
                <input type="checkbox" checked={copyTargets.includes(f)}
                  onChange={()=>setCopyTargets(t=>t.includes(f)?t.filter(x=>x!==f):[...t,f])} />
                {f}
              </label>
            ))}
            <div style={{display:"flex",gap:8,marginTop:12}}>
              <button onClick={()=>setCopyMenuOpen(false)} style={{flex:1,border:`1px solid ${C.border}`,background:"#fff",color:C.muted,borderRadius:7,padding:"8px 0",fontSize:12,fontWeight:600,cursor:"pointer"}}>Cancel</button>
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
        <button onClick={()=>{ if(overrideOpen){ onChange("price_override",""); } setOverrideOpen(p=>!p); }}
          title="Override price per sqft for this area"
          style={{border:"none",borderRadius:6,cursor:"pointer",fontSize:11,fontWeight:700,padding:"5px 10px",flex:1,
            background:overrideOpen?"#7c3aed":"rgba(255,255,255,0.2)",color:"#fff"}}>
          💲 {overrideOpen?"✕ Price":"Price"}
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

    {overrideOpen && (
      <div style={{background:"#f5f3ff",border:"1px solid #ddd6fe",borderRadius:7,padding:"8px 10px",marginBottom:6}}>
        <div style={{fontSize:10,color:"#6d28d9",fontWeight:700,textTransform:"uppercase",marginBottom:4}}>
          Custom price for this job (overrides catalog pricing)
        </div>
        <div style={{display:"flex",alignItems:"center",gap:6}}>
          <span style={{fontSize:12,color:"#6d28d9"}}>$</span>
          <input type="number" placeholder="0.00" value={area.price_override||""}
            onChange={e=>onChange("price_override",e.target.value)}
            style={{...XS,width:90}} />
          <span style={{fontSize:11,color:"#6d28d9"}}>/ sqft × {fmt(computedSqft)} ft²</span>
        </div>
      </div>
    )}

      {/* area type */}
      <div style={{ display:"flex", gap:4, marginBottom:2, alignItems:"center", borderBottom:`1px solid ${C.border}`, paddingBottom:3 }}>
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
        <button onClick={onDelete} style={{ border:"none", background:"none", color:C.faint, cursor:"pointer", fontSize:16, padding:"0 2px", lineHeight:1, flexShrink:0 }}>✕</button>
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
          <div style={{ display:"flex", gap:4, marginBottom:2, borderBottom:`1px solid ${C.border}`, paddingBottom:3 }}>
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
                {matLines.length>2 && <button onClick={()=>removeMatLine(idx)} style={{border:"none",background:"none",color:C.faint,cursor:"pointer",fontSize:14,padding:"0 2px",lineHeight:1,flexShrink:0}}>✕</button>}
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
                  <button onClick={()=>onChange("options",areaOptions.filter((_,j)=>j!==oi))} style={{border:"none",background:"none",color:C.faint,cursor:"pointer",fontSize:12,padding:0}}>✕</button>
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
                        {optLines.length>2&&<button onClick={()=>{const lines=optLines.filter((_,j)=>j!==li);const opts=[...areaOptions];opts[oi]={...opts[oi],mat_lines:lines};onChange("options",opts);}} style={{border:"none",background:"none",color:C.faint,cursor:"pointer",fontSize:13,padding:0}}>✕</button>}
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
      <div style={{ borderTop:`1px solid ${C.border}`, paddingTop:4, marginTop:2, position:"relative" }}>
  {calcOpen && (
    <div style={{position:"absolute",bottom:"100%",left:0,right:0,zIndex:50,
        background:"#fff",border:`2px solid ${C.ink}`,borderRadius:10,
        padding:8,boxShadow:"0 -4px 16px rgba(0,0,0,.2)",marginBottom:4}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
        <span style={{fontSize:10,fontWeight:700,color:C.muted}}>🧮 Calculator</span>
        <button onClick={()=>{setCalcOpen(false);setCalcExpr("");}}
          style={{border:"none",background:"none",color:C.faint,fontSize:16,cursor:"pointer",padding:0}}>✕</button>
      </div>
      {calcError && <div style={{color:"#dc2626",fontSize:10,fontWeight:600,marginBottom:2}}>⚠️ Not a valid expression — check for a trailing +, ×, etc. and fix it below, nothing was lost</div>}
      <input readOnly value={calcExpr||"0"}
        style={{...XS,width:"100%",marginBottom:6,textAlign:"right",fontSize:18,fontWeight:700,height:36}} />
      <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:4,marginBottom:6}}>
        {["7","8","9","÷","4","5","6","×","1","2","3","−","C","0",".","+"].map(k=>(
          <button key={k} onClick={()=>calcPress(k==="÷"?"/":k==="×"?"*":k==="−"?"-":k)}
            style={{height:32,borderRadius:6,border:`1px solid ${C.border}`,background:"#f8fafc",
              fontSize:14,fontWeight:600,cursor:"pointer",color:C.ink}}>{k}</button>
        ))}
      </div>
      <div style={{display:"flex",gap:4,marginBottom:6}}>
        <button onClick={()=>calcPress("⌫")} style={{flex:1,height:32,borderRadius:6,border:`1px solid ${C.border}`,background:"#f8fafc",fontSize:13,fontWeight:600,cursor:"pointer"}}>⌫</button>
        <button onClick={()=>calcPress("=")} style={{flex:1,height:32,borderRadius:6,border:"none",background:C.ink,color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer"}}>=</button>
      </div>
      <div style={{display:"flex",gap:4}}>
        <button onClick={()=>useCalcResult("mh")} style={{flex:1,height:30,borderRadius:6,border:"none",background:"#059669",color:"#fff",fontSize:11,fontWeight:700,cursor:"pointer"}}>→ Use as H</button>
        <button onClick={()=>useCalcResult("ml")} style={{flex:1,height:30,borderRadius:6,border:"none",background:"#059669",color:"#fff",fontSize:11,fontWeight:700,cursor:"pointer"}}>→ Use as L</button>
      </div>
    </div>
  )}
  <div style={{ display:"flex", gap:3, alignItems:"center", marginBottom:4 }}>
    <button onClick={()=>setCalcOpen(p=>!p)} type="button"
      style={{border:`1px solid ${C.border}`,background:calcOpen?C.ink:"#f8fafc",
        color:calcOpen?"#fff":C.muted,borderRadius:5,width:28,height:30,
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
            className="area-mq-input" style={{...I,...noArrow,width:36,padding:"0 3px",textAlign:"center",height:30,fontSize:13}} />
          <span style={{fontSize:11,color:C.faint}}>×</span>
          <input placeholder="H" inputMode="decimal" value={area.mh||""}
            onChange={e=>onChange("mh",e.target.value)}
            onBlur={commitMeasurement} onKeyDown={e=>e.key==="Enter"&&commitMeasurement()}
            className="area-hl-input" style={{...I,...noArrow,flex:1,padding:"0 4px",textAlign:"center",height:30,fontSize:13}} />
          <span style={{fontSize:11,color:C.faint}}>×</span>
          <input placeholder="L" inputMode="decimal" value={area.ml||""}
            onChange={e=>onChange("ml",e.target.value)}
            onBlur={commitMeasurement} onKeyDown={e=>e.key==="Enter"&&commitMeasurement()}
            className="area-hl-input" style={{...I,...noArrow,flex:1,padding:"0 4px",textAlign:"center",height:30,fontSize:13}} />
          <span style={{fontSize:11,fontWeight:700,color:livePreview>0?C.green:C.ink,whiteSpace:"nowrap"}}>
            {livePreview>0?`${fmt(livePreview)}→`:""}{fmt(computedSqft)}ft²
          </span>
        </div>
        {(area.measurements||[]).length>0 && (
          <div style={{ display:"flex", flexWrap:"wrap", gap:3, marginBottom:4 }}>
            {area.measurements.map((m,i)=>(
              <span key={i} style={{ display:"inline-flex", alignItems:"center", gap:2,
                  background:isComplete?"#dcfce7":C.chip, borderRadius:4, padding:"2px 6px", fontSize:10, color:C.muted }}>
                <span
                  onClick={()=>onChange("paint_sqft", String(Math.round(((parseFloat(area.paint_sqft)||0)+m.sqft)*100)/100))}
                  title="Tap to add this measurement's sqft to Intumescent paint below"
                  style={{cursor:"pointer"}}>
                  {m.h}×{m.l}{m.q>1?`×${m.q}`:""}&nbsp;<b style={{color:C.ink}}>{fmt(m.sqft)}</b>
                </span>
                <button onClick={e=>{e.stopPropagation();delMeas(i);}} style={{border:"none",background:"none",cursor:"pointer",color:C.faint,fontSize:11,padding:0,lineHeight:1}}>✕</button>
              </span>
            ))}
          </div>
        )}
        <div style={{ display:"flex", alignItems:"center", gap:6 }}>
          <span style={{fontSize:10,color:C.faint,whiteSpace:"nowrap"}}>− deduct</span>
          <input placeholder="ft²" inputMode="decimal" value={area.deduct_sqft||""}
            onChange={e=>{
              const d=parseFloat(e.target.value)||0;
              onChange("deduct_sqft",e.target.value);
              const raw=(area.measurements||[]).reduce((s,m)=>s+m.sqft,0);
              onChange("sqft",Math.max(0,Math.round(raw-d)));
            }}
            className="area-deduct" style={{...I,...noArrow,width:70,padding:"0 6px",height:30,fontSize:12}} />
          {totalCost>0&&<div style={{marginLeft:"auto",fontWeight:700,color:C.green,fontSize:13}}>Total ${fmt(totalCost)}</div>}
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
                style={{...I,...noArrow,width:70,padding:"0 6px",height:26,fontSize:12}} />
              <span style={{fontSize:10,color:"#c2410c"}}>ft²</span>
              {Number(area.paint_sqft)>0 && (
                <button onClick={()=>onChange("paint_sqft","")} title="Clear"
                  style={{border:"none",background:"none",color:"#c2410c",cursor:"pointer",fontSize:11,padding:0}}>↺</button>
              )}
              {Number(area.paint_sqft)>0 && (()=>{
                const paintMat=materialMap&&Object.values(materialMap).find(m=>m.name?.toLowerCase().includes("intumescent"));
                return paintMat
                  ? <span style={{marginLeft:"auto",fontSize:11,color:"#c2410c",fontWeight:600}}>${fmt(Number(area.paint_sqft)*Number(paintMat.price_per_unit||0))}</span>
                  : <span style={{marginLeft:"auto",fontSize:10,color:"#9a3412"}}>⚠️ Set price: Settings → Materials → "Intumescent Paint"</span>;
              })()}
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
            style={{...I,width:"100%",fontSize:11,color:"#92400e",background:"#fffbeb",borderColor:"#fde68a"}} />
        </div>
      </div>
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

// ── EstimatePanel ─────────────────────────────────────────────────────────────
function EstimatePanel({ floors, areas, materialMap, variantMap, crewNotes, projectName, projectAddress, customer }) {
  function floorTotal(floor) {
    return (areas[floor]||[]).filter(a=>!a.is_optional).reduce((s,a)=>s+getAreaTotalCost(a,materialMap,variantMap),0);
  }
  const total = floors.reduce((s,f)=>s+floorTotal(f),0);
  return (
    <div style={{ fontSize:11, lineHeight:1.55 }}>
      {customer && (
        <div style={{ marginBottom:7, paddingBottom:6, borderBottom:`1px solid ${C.border}` }}>
          <div style={{fontWeight:700,fontSize:12,color:C.ink}}>{customer.name}</div>
          {customer.phone&&<div style={{color:C.muted}}>{customer.phone}</div>}
          {customer.company_name&&<div style={{color:C.muted}}>{customer.company_name}</div>}
          {customer.email&&<div style={{color:C.faint,fontSize:10}}>{customer.email}</div>}
        </div>
      )}
      {(projectName||projectAddress)&&(
        <div style={{ marginBottom:6, paddingBottom:6, borderBottom:`1px solid ${C.border}`, fontSize:11, color:C.muted }}>
          {projectName&&<span style={{fontWeight:600,color:C.ink}}>{projectName} </span>}
          {projectAddress}
        </div>
      )}
      {(crewNotes.const_type||crewNotes.fire_blocking||crewNotes.ladder||crewNotes.parking||crewNotes.units||crewNotes.extra_notes)&&(
        <div style={{ marginBottom:6, paddingBottom:6, borderBottom:`1px solid ${C.border}`, fontSize:10, color:C.muted, lineHeight:1.6 }}>
          {crewNotes.const_type&&<div style={{fontWeight:700,color:C.ink}}>{crewNotes.const_type}</div>}
          {crewNotes.fire_blocking&&<span>Fire Blocking: <b style={{color:C.ink}}>{crewNotes.fire_blocking}</b> · </span>}
          {crewNotes.ladder&&<span>Ladder: <b style={{color:C.ink}}>{crewNotes.ladder}</b> · </span>}
          {crewNotes.parking&&<span>Parking: <b style={{color:C.ink}}>{crewNotes.parking}</b></span>}
          {crewNotes.units&&<div>{crewNotes.units} units</div>}
          {crewNotes.extra_notes&&<div style={{marginTop:1,fontStyle:"italic"}}>{crewNotes.extra_notes}</div>}
        </div>
      )}
      {(()=>{
       const allAreas=floors.flatMap(floor=>(areas[floor]||[]).filter(a=>a.area_type&&!a.is_optional).map(a=>({...a,floor})));
        if(!allAreas.length) return <div style={{color:C.faint,fontSize:10,textAlign:"center",padding:"10px 0"}}>No areas yet</div>;
        const hasPhases=allAreas.some(a=>a.phase===1||a.phase===2);
        function buildGroups(list){
          const gm={};
          list.forEach(a=>{
            const mls=(a.mat_lines&&a.mat_lines.length>0)?a.mat_lines:[{material:a.material||"",thickness_in:a.thickness_in||"",r_value:a.r_value||"",oc:a.oc||""}];
            const key=a.area_type+"||||"+mls.map(ml=>ml.material+"|"+ml.thickness_in+"|"+ml.r_value).join("+");
            if(!gm[key]) gm[key]={area_type:a.area_type,floors:[],mat_lines:mls,totalSqft:0,totalCost:0,totalPaintSqft:0,deductTotal:0,measurements:[],notes:[],floorOrder:floors.indexOf(a.floor)};
            const g=gm[key];
            if(!g.floors.includes(a.floor)) g.floors.push(a.floor);
            if(floors.indexOf(a.floor)<g.floorOrder) g.floorOrder=floors.indexOf(a.floor);
            g.totalSqft+=a.sqft||0; g.totalCost+=getAreaTotalCost(a,materialMap,variantMap);
            // Paint only ever applies over spray foam - a paint_sqft value left
            // over from before the material was switched away from foam must
            // not resurface here, same rule as the cost calc and Field Report.
            const areaHasFoam = mls.some(ml=>{
              const m=(ml.material||"").toLowerCase();
              return m.includes("closed")||m.includes("open cell")||m.includes("open-cell");
            });
            if(areaHasFoam) g.totalPaintSqft+=Number(a.paint_sqft||0);
            g.deductTotal+=Number(a.deduct_sqft)||0;
            g.measurements.push(...(a.measurements||[]));
            if(a.note&&a.note.trim()) g.notes.push({floor:a.floor,text:a.note.trim()});
          });
          return Object.values(gm).sort(scopeCompare);
        }
        function renderGroups(groups){
          return groups.map((g,i)=>{
            const thick=g.mat_lines[0]?.thickness_in||"";
            const floorLabel=g.floors.sort((a,b)=>floors.indexOf(a)-floors.indexOf(b)).map(f=>f.replace(" Floor","")).join(", ");
            const matLabel=g.mat_lines.length>1?"Combo: "+g.mat_lines.map(ml=>((ml.material||"")+" "+formatRValue(ml.r_value||"")).trim()).join(" + "):((g.mat_lines[0]?.material||"")+" "+formatRValue(g.mat_lines[0]?.r_value||"")+" "+(g.mat_lines[0]?.oc||"")).trim();
            const {qty,unit}=calcArea(g.totalSqft,thick,materialMap[g.mat_lines[0]?.material],g.mat_lines[0]?.r_value,variantMap);
            const measStr=g.measurements.length>0?g.measurements.map(m=>`${m.h}×${m.l}${m.q>1?`×${m.q}`:""}`).join("  "):"";
            const showFloorOnNote = g.floors.length>1;
            return (
              <div key={i} style={{paddingBottom:5,marginBottom:5,borderBottom:`1px solid ${C.chip}`}}>
                <div style={{flex:1,paddingRight:4,lineHeight:1.5}}>
                  <div style={{fontWeight:700,fontSize:12,color:C.ink}}>{floorLabel} — {g.area_type}</div>
                  <div style={{fontSize:10,color:C.muted,lineHeight:1.5}}>
                    {thick&&<span>{thick} </span>}{matLabel}{" · "}{fmt(g.totalSqft)} ft²
                    {qty>0&&` → ${fmt(qty)} ${unit?.replace("_"," ")}`}
                    {g.totalSqft===0&&<span style={{color:"#b45309",fontWeight:700}}> — ⚠ INCOMPLETE, not yet measured</span>}
                  </div>
                  {measStr&&<div style={{fontSize:10,color:C.faint,lineHeight:1.5}}>{measStr}{g.deductTotal>0&&<span style={{color:"#ef4444",fontWeight:700,marginLeft:6}}>−{fmt(g.deductTotal)} ft² deducted</span>}</div>}
                  {g.totalPaintSqft>0&&<div style={{fontSize:10,color:"#c2410c"}}>🎨 Paint {fmt(g.totalPaintSqft)} ft²</div>}
                  {g.notes.length>0 && (()=>{
                    // Merge identical notes across floors into one line (same
                    // exact-match-only rule as the Field Report) instead of
                    // repeating "Bathrooms only" once per floor.
                    const byText = {};
                    g.notes.forEach(n=>{
                      if(!byText[n.text]) byText[n.text] = { text:n.text, floors:[] };
                      byText[n.text].floors.push(n.floor);
                    });
                    return Object.values(byText).map((n,ni)=>(
                      <div key={ni} style={{fontSize:10,color:"#92400e",fontStyle:"italic",marginTop:1}}>
                        📝 {showFloorOnNote?`${n.floors.map(f=>f.replace(" Floor","")).join(", ")}: `:""}{n.text}
                      </div>
                    ));
                  })()}
                </div>
              </div>
            );
          });
        }
        const PH={borderRadius:5,padding:"2px 8px",fontSize:10,fontWeight:800,marginBottom:4,marginTop:6,display:"inline-block"};
        if(!hasPhases) return renderGroups(buildGroups(allAreas));
        return (<>
          {allAreas.some(a=>a.phase===1)&&<><div style={{...PH,background:"#eff6ff",color:"#1d4ed8"}}>🔵 1st Phase</div>{renderGroups(buildGroups(allAreas.filter(a=>a.phase===1)))}</>}
          {allAreas.some(a=>a.phase===2)&&<><div style={{...PH,background:"#f5f3ff",color:"#6d28d9"}}>🟣 2nd Phase</div>{renderGroups(buildGroups(allAreas.filter(a=>a.phase===2)))}</>}
          {allAreas.some(a=>!a.phase)&&<><div style={{...PH,background:"#f9fafb",color:C.faint}}>Unassigned</div>{renderGroups(buildGroups(allAreas.filter(a=>!a.phase)))}</>}
        </>);
      })()}
      {(()=>{
        // Collect all options from all areas
        // Collect per-area sub-options (from + Add Option button)
        const allSubOptions = floors.flatMap(floor=>
          (areas[floor]||[]).filter(a=>a.area_type&&a.sqft).flatMap(a=>{
            try{
              const opts = Array.isArray(a.options)?a.options:(typeof a.options==="string"?JSON.parse(a.options||"[]"):[]);
              return (opts||[]).filter(o=>o.material||o.label).map((o,oi)=>({...o,_area:a,_floor:floor,_oi:oi}));
            }catch(e){ return []; }
          })
        );
        const optionalAreas=floors.flatMap(floor=>(areas[floor]||[]).filter(a=>a.area_type&&a.is_optional).map(a=>({...a,floor}))).sort((x,y)=>scopeCompare({area_type:x.area_type,floors:[x.floor]},{area_type:y.area_type,floors:[y.floor]}));
        if(!optionalAreas.length && !allSubOptions.length) return null;
        return (
          <div style={{marginTop:4,marginBottom:8,paddingTop:8,borderTop:`1px dashed ${C.border}`}}>
            <div style={{fontSize:10,fontWeight:800,color:"#f59e0b",textTransform:"uppercase",letterSpacing:0.4,marginBottom:6}}>
              ⭐ Options
            </div>
            {optionalAreas.map((a,i)=>{
              const mls=(a.mat_lines&&a.mat_lines.length>0)?a.mat_lines:[{material:a.material||"",thickness_in:a.thickness_in||"",r_value:a.r_value||""}];
              const matLabel=(mls.length>1?[mls[0]?.thickness_in,"Combo:",mls.map(ml=>[ml.material,formatRValue(ml.r_value)].filter(Boolean).join(" ")).join(" + ")].filter(Boolean).join(" "):[mls[0]?.thickness_in,mls[0]?.material,formatRValue(mls[0]?.r_value)].filter(Boolean).join(" "));
              const measStr=(a.measurements||[]).length>0?a.measurements.map(m=>`${m.h}×${m.l}${m.q>1?`×${m.q}`:""}`).join("  "):"";
              return (
                <div key={i} style={{paddingBottom:5,marginBottom:5,borderBottom:`1px solid ${C.chip}`}}>
                  <div style={{flex:1,paddingRight:4,lineHeight:1.5}}>
                    <div style={{fontWeight:700,fontSize:12,color:C.ink}}>{a.floor.replace(" Floor","")} — {a.area_type}</div>
                    <div style={{fontSize:10,color:C.muted,lineHeight:1.5}}>
                      {matLabel}{" · "}{fmt(a.sqft)} ft²
                      {!(a.sqft>0)&&<span style={{color:"#b45309",fontWeight:700}}> — ⚠ INCOMPLETE, not yet measured</span>}
                    </div>
                    {measStr&&<div style={{fontSize:10,color:C.faint,lineHeight:1.5}}>{measStr}{Number(a.deduct_sqft)>0&&<span style={{color:"#ef4444",fontWeight:700,marginLeft:6}}>−{fmt(a.deduct_sqft)} ft² deducted</span>}</div>}
                {(()=>{
                  const foam = mls.some(ml=>{ const m=(ml.material||"").toLowerCase(); return m.includes("closed")||m.includes("open cell")||m.includes("open-cell"); });
                  return foam && Number(a.paint_sqft)>0 ? <div style={{fontSize:10,color:"#c2410c"}}>🎨 Paint {fmt(a.paint_sqft)} ft²</div> : null;
                })()}
                {a.note&&a.note.trim()&&a.note.trim()!==(a.optional_note||"").trim()&&<div style={{fontSize:10,color:"#92400e",fontStyle:"italic",marginTop:1}}>📝 {a.note.trim()}</div>}
                {a.optional_note&&<div style={{fontSize:10,color:"#92400e",fontStyle:"italic",marginTop:1}}>📝 {a.optional_note}</div>}
                  </div>
                </div>
              );
            })}
            {/* Sub-options (per-area alternatives) */}
            {allSubOptions.length>0&&(
              <div style={{marginTop:6,paddingTop:6,borderTop:`1px dashed ${C.chip}`}}>
                <div style={{fontSize:10,fontWeight:800,color:"#92400e",textTransform:"uppercase",letterSpacing:0.4,marginBottom:4}}>⚡ Sub-Options</div>
                {(()=>{
                  // Merge identical sub-options across floors (same label +
                  // area type + exact material spec + exact note) into one
                  // row with a summed sqft, instead of repeating "Instead
                  // comfort batt — 3rd / 2nd / 1st — Ceiling" three times -
                  // same exact-match-only rule as the notes above and the
                  // Field Report's own Sub-Options section.
                  const merged = {};
                  allSubOptions.forEach(o=>{
                    const optMls=(o.mat_lines||[]).length>0?o.mat_lines:[{material:o.material||"",thickness_in:o.thickness_in||o._area?.thickness_in||"",r_value:o.r_value||o._area?.r_value||""}];
                    const matKey = optMls.map(ml=>(ml.material||"")+"|"+(ml.thickness_in||"")+"|"+(ml.r_value||"")).join("+");
                    const key = (o.label||"")+"||||"+(o._area.area_type||"")+"||||"+matKey+"||||"+(o.note||"");
                    if(!merged[key]) merged[key] = { label:o.label, area_type:o._area.area_type, optMls, note:o.note, sqft:0, floors:[] };
                    merged[key].sqft += Number(o._area.sqft)||0;
                    if(!merged[key].floors.includes(o._floor)) merged[key].floors.push(o._floor);
                  });
                  return Object.values(merged).sort(scopeCompare).map((o,i)=>{
                    const matLabel=(o.optMls.length>1?[o.optMls[0]?.thickness_in,"Combo:",o.optMls.map(ml=>[ml.material,formatRValue(ml.r_value)].filter(Boolean).join(" ")).join(" + ")].filter(Boolean).join(" "):[o.optMls[0]?.thickness_in,o.optMls[0]?.material,formatRValue(o.optMls[0]?.r_value)].filter(Boolean).join(" "));
                    const optTotalR = o.optMls.reduce((sum,ml)=>{
                      const r = parseInt((ml.r_value||"").replace(/\D/g,""))||0;
                      return sum+r;
                    },0);
                    return (
                      <div key={i} style={{fontSize:11,color:"#92400e",marginBottom:4,paddingLeft:6,borderLeft:"2px solid #fed7aa"}}>
                        <div style={{fontWeight:800,display:"flex",justifyContent:"space-between"}}>
                          <span>{o.label} <span style={{fontWeight:500}}>— {o.floors.join(", ")} — {o.area_type}</span></span>
                          {optTotalR>0&&<span style={{color:"#059669",fontWeight:800}}>Total R{optTotalR}</span>}
                        </div>
                        <div style={{fontSize:10,color:C.muted}}>{matLabel} · {fmt(o.sqft)} ft²</div>
                        {o.note&&<div style={{fontSize:10,color:"#b45309",fontStyle:"italic"}}>📝 {o.note}</div>}
                      </div>
                    );
                  });
                })()}
              </div>
            )}
          </div>
        );
      })()}

      <div style={{ display:"flex", justifyContent:"space-between", paddingTop:6, borderTop:`2px solid ${C.ink}`, fontWeight:700 }}>
        <span style={{fontSize:12}}>Total measured</span>
        <span style={{fontSize:15,color:C.ink}}>{fmt(floors.reduce((s,f)=>s+(areas[f]||[]).filter(a=>a.area_type).reduce((s2,a)=>s2+(a.sqft||0),0),0))} ft²</span>
      </div>

    </div>
  );
}

// For combo areas, an override applies once to the whole area — only the
// first mat_line carries the overridden price, the rest are zeroed out so
// the total isn't multiplied by the number of combo layers.
function calcAreaForSave(area, ml, mi, mat, variantMap) {
  if(area.price_override && Number(area.price_override)>0){
    if(mi===0){
      const sellPrice = Number(area.price_override);
      const q = Math.round(area.sqft||0);
      return { qty:q, unit:"sqft", unit_price:sellPrice, line_total:Math.round((area.sqft||0)*sellPrice*100)/100 };
    }
    return { qty:0, unit:"sqft", unit_price:0, line_total:0 };
  }
  return calcArea(area.sqft, ml.thickness_in, mat, ml.r_value, variantMap);
}
function isAreaComplete(area) {
  const lines=area.mat_lines&&area.mat_lines.length>0?area.mat_lines:[{material:area.material||""}];
  const mat=lines[0].material;
  return !!(area.area_type&&mat&&mat!=="__custom_mat__"&&area.sqft>0);
}

function getAreaTotalCost(area, materialMap, variantMap) {
  const raw=(area.measurements||[]).reduce((s,m)=>s+(m.sqft||0),0);
  const d=parseFloat(area.deduct_sqft)||0;
  const safeSqft=raw>0?Math.max(0,Math.round(raw-d)):(area.sqft||0);
  // Per-job manual price override — bypasses the catalog/variant pricing
  // entirely for this one area on this one estimate.
  if(area.price_override && Number(area.price_override)>0){
    return Math.round(safeSqft*Number(area.price_override)*100)/100;
  }
  const lines=area.mat_lines&&area.mat_lines.length>0?area.mat_lines:[{material:area.material||"",thickness_in:area.thickness_in||"",r_value:area.r_value||"",oc:area.oc||""}];
  let matCost = lines.reduce((sum,ml)=>{
    const mat=materialMap[ml.material];
    return sum+calcArea(safeSqft,ml.thickness_in,mat,ml.r_value,variantMap).line_total;
  },0);

  // Intumescent paint cost — looks up "Intumescent Paint" (or any material
  // with "intumescent" in the name) in Settings → Materials and prices it
  // at the paint_sqft area input. Only charged when at least one of this
  // area's materials is actually spray foam (closed/open cell) - paint
  // only ever applies over foam, so a paint_sqft value left over from
  // before the material was changed to something else (batt, board, etc.)
  // must never silently add a cost the area no longer needs.
  const paintSqft = Number(area.paint_sqft||0);
  const paintEligible = lines.some(ml=>{
    const m=(ml.material||"").toLowerCase();
    return m.includes("closed")||m.includes("open cell")||m.includes("open-cell");
  });
  if(paintSqft>0 && paintEligible && materialMap){
    const paintMat = Object.values(materialMap).find(m=>
      m.name?.toLowerCase().includes("intumescent")
    );
    if(paintMat) matCost += paintSqft * Number(paintMat.price_per_unit||0);
  }
  return Math.round(matCost*100)/100;
}

// ── Main ──────────────────────────────────────────────────────────────────────
export default function ProjectEstimate() {
  const { company } = useAuth();
  const offersBoardPlaster = company?.offers_board_plaster === true;
  const [searchParams]=useSearchParams();
  const navigate=useNavigate();
  const {id:projectId}=useParams();
  const leadId=searchParams.get("leadId");
  const resumeMode=searchParams.get("resume")==="1";
  const fromDrawing=searchParams.get("from_drawing")==="1";
  const addressParam=searchParams.get("address")||"";
  const isEditing=!!projectId;
  const [isLocked, setIsLocked] = useState(false); // true when pipeline_status is sent
  const [loadedUpdatedAt, setLoadedUpdatedAt] = useState(null); // for conflict detection - the project's updated_at as of when THIS session last loaded/saved it
  function logEvent(msg){ sharedLogEvent(msg, "Estimate"); }

  const [floors, setFloorsRaw]=useState(["Attic","3rd","2nd","1st","Basement"]);
  // Always deduplicate floors — this is the ONLY place floors state is set
  const setFloors = (v) => setFloorsRaw(prev => {
    const next = typeof v === "function" ? v(prev) : v;
    return [...new Set((next||[]).filter(f=>f && f!=="Floor"))];
  });
  const [activeFloor,setActiveFloor]=useState("Attic");
  const [pendingFloor,setPendingFloor]=useState(null);
  const [areas,setAreas]=useState(()=>{const i={};DEFAULT_FLOORS.forEach(f=>{i[f]=[];});return i;});
  const [materials,setMaterials]=useState([]);
  const [companyAreaTypes,setCompanyAreaTypes]=useState([]);  // this company's configured list from Settings (list_area_type) — authoritative when present
  const [dbThickOpts,setDbThickOpts]=useState([]);  // DB-driven thickness options
  const [dbRVals,setDbRVals]=useState([]);           // DB-driven R-value options
  const [dbConstTypes,setDbConstTypes]=useState([]); // DB-driven job/construction type options
  const [dbLadderOpts,setDbLadderOpts]=useState([]); // DB-driven ladder size options
  const [matCostsLive,setMatCostsLive]=useState([]);
  const [variantsLive,setVariantsLive]=useState([]);
  const [matTypesLive,setMatTypesLive]=useState([]);      // Layer 1
  const [matProductsLive,setMatProductsLive]=useState([]); // Layer 2
  const [leads,setLeads]=useState([]);
  const [selectedLeadId,setSelectedLeadId]=useState(leadId||"");
  const [projectName,setProjectName]=useState("");
  const [projectAddress,setProjectAddress]=useState(addressParam||"");
  const [crewNotes,setCrewNotes]=useState({const_type:"",fire_blocking:"",parking:"",ladder:"",units:"",extra_notes:""});
  const [saving,setSaving]=useState(false);
  const [draftKey,setDraftKey]=useState(null);
  const [draftRestored,setDraftRestored]=useState(false);
  const [saved,setSaved]=useState(false);
  const [savedProjectId,setSavedProjectId]=useState(projectId||null);
  const [laborRoles,setLaborRoles]=useState([
    {role:"Lead Installer",hours:"8",days:"1",people:1,rate:55},
    {role:"Helper",hours:"8",days:"1",people:1,rate:35},
    {role:"",hours:"8",days:"1",people:1,rate:0},
    {role:"",hours:"8",days:"1",people:1,rate:0},
  ]);
  const [jobMiles,setJobMiles]=useState("");
  const [fuelRate,setFuelRate]=useState(0.67);
  const [salesReps,setSalesReps]=useState([]);
  const [selectedRep,setSelectedRep]=useState("");
  const [newFloorName,setNewFloorName]=useState("");
  const [addingFloor,setAddingFloor]=useState(false);
  const [deleteConfirmInfo,setDeleteConfirmInfo]=useState(null); // {floor, idx, area} - in-app delete confirmation
  const [showVoiceCapture,setShowVoiceCapture]=useState(false);

  // Converts staged voice-dictated entries into real area objects and adds
  // them to whichever floor each one specifies - same shape addArea()
  // produces, so everything downstream (pricing, combo editing, etc.)
  // treats them identically to a manually-added area.
  function transferVoiceEntries(entries){
    setAreas(prev=>{
      const next = {...prev};
      entries.forEach((e,i)=>{
        const targetFloor = e.floor || activeFloor;
        if(!next[targetFloor]) next[targetFloor] = [];
        const measurements = (e.measurements||[]).map(m=>({h:m.h,l:m.l,q:m.q||1,sqft:m.sqft}));
        const sqft = Math.round(measurements.reduce((s,m)=>s+m.sqft,0)*100)/100;
        const mat_lines = e.combo
          ? e.combo.map((c,ci)=>({id:ci+1,material:c.material||"",thickness_in:c.thickness_in||e.thickness_in||"",r_value:"",oc:""}))
          : [{id:1,material:e.material||"",thickness_in:e.thickness_in||"",r_value:"",oc:""}];
        const areaObj = {
          temp_id: Date.now()+i, floor: targetFloor, area_type: e.area_type||"",
          material: e.combo ? "__combo__" : (e.material||""),
          thickness_in: e.thickness_in||"", r_value:"", oc:"",
          sqft, measurements, mh:"", ml:"", mq:"1",
          deduct_sqft:"", paint_sqft:"", price_override:"", phase:null,
          _collapsed:false, options:[], is_optional:false, mat_lines, note:"",
        };
        next[targetFloor] = [areaObj, ...next[targetFloor]];
      });
      return next;
    });
    setShowVoiceCapture(false);
  }
  const [panelOpen,setPanelOpen]=useState(false);
  const [loadingProject,setLoadingProject]=useState(isEditing);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const initialLoadDone = useRef(false);
  const wasSaved = useRef(false);
  const savingRef = useRef(false); // real lock against overlapping saves - unlike the `saving` state, this applies to SILENT saves too, and updates synchronously (no React batching delay) so two saves firing close together can't both slip past the check
  const autoSaveTimer = useRef(null);
  const areaListRef = useRef(null);
  // Tracks whether the 3-second debounced DB autosave below is currently
  // "armed" (scheduled but hasn't fired yet). Used by the unmount-flush
  // effect further down: without this, navigating to another screen
  // within that 3-second window just cancelled the pending DB save -
  // the edit was still safe in the localStorage draft, but the DATABASE
  // kept whatever was last actually saved, which could be older/partial.
  // That mismatch is exactly what produced "I come back and it's blank,
  // but there's an old version of this job AND a leftover draft with the
  // same customer" - the draft had the newer data, the DB had the older
  // data, and neither screen you land on shows both at once.
  const pendingAutosaveRef = useRef(false);
  // Always holds the CURRENT render's saveProject closure (which closes
  // over the current areas/crewNotes/etc.) so the unmount-only effect
  // below can call the latest version instead of a stale one from
  // whenever the component first mounted.
  const saveProjectRef = useRef(null);
  saveProjectRef.current = saveProject;
  const savedIdRef = useRef(null);
  savedIdRef.current = projectId || savedProjectId;
  // Real synchronous lock for pushToBoardPlaster - see its own comment.
  const pushBPLockRef = useRef(false);

  // Auto-save to localStorage immediately on every area change,
  // and to the DB 3 seconds after changes stop — so no data is lost
  // even if the user navigates away without clicking Save.
  useEffect(()=>{
    if(!initialLoadDone.current) return;
    saveDraftNow();
    clearTimeout(autoSaveTimer.current);
    pendingAutosaveRef.current = true;
    autoSaveTimer.current = setTimeout(()=>{
      pendingAutosaveRef.current = false;
      // In edit mode: always auto-save directly to DB (project ID already exists).
      // In new-project mode: only auto-save once a project ID exists (after first manual save).
      const targetId = projectId || savedProjectId;
      // saveProject() already checks navigator.onLine itself and handles
      // both cases correctly (writes the draft to localStorage and waits
      // for the "online" listener below when offline, saves to the DB
      // directly when online) - so it's always safe to call here. The
      // offline branch used to instead enqueue a {type:"pending_save"}
      // entry into the generic offline-write queue, but that queue only
      // knows how to replay "upsert"/"insert"/"update"/"delete" entries -
      // "pending_save" matched none of them, so flushQueue() silently
      // counted it as succeeded without ever writing the real area data,
      // and the "X synced" banner would report success for a save that
      // never actually happened over the network.
      if(selectedLeadId && targetId) saveProject({silent:true});
    }, 3000);
    return ()=>clearTimeout(autoSaveTimer.current);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[areas, crewNotes]);

  // FLUSH ON NAVIGATE AWAY: if the debounced autosave above is still
  // armed when this page unmounts (the user clicked to another screen
  // before the 3 seconds elapsed), fire the save now instead of just
  // letting the timer get cancelled. This only runs on real unmount
  // (empty dependency array), and reads through saveProjectRef so it
  // always uses the latest data, never a stale closure from mount time.
  useEffect(()=>{
    return ()=>{
      if(pendingAutosaveRef.current){
        pendingAutosaveRef.current = false;
        saveProjectRef.current?.({silent:true});
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);

  // PHONE SWITCHED APPS / SCREEN LOCKED: if a debounced autosave is still
  // waiting, save right now - the page may be frozen or reloaded before the
  // 3-second timer would have fired.
  useEffect(()=>{
    const onHide = ()=>{
      // Only for a project that already exists. A brand-new, never-saved estimate
      // is protected by its on-device draft - silently INSERTING a project just
      // because the phone switched apps is how duplicates got created.
      if(document.visibilityState==="hidden" && pendingAutosaveRef.current && savedIdRef.current){
        pendingAutosaveRef.current = false;
        clearTimeout(autoSaveTimer.current);
        saveProjectRef.current?.({silent:true});
      }
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onHide);
    return ()=>{
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onHide);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);

  // RELOADED ONTO A BLANK "NEW ESTIMATE": phones free background tabs, and when
  // the page comes back it reloads the address it was on. If an estimate for this
  // customer was saved a few minutes ago, offer it instead of starting a second,
  // empty one. Only runs for a page that was just (re)loaded - never when you
  // tapped "+ New" inside the app.
  useEffect(()=>{
    if(isEditing || resumeMode || !isFreshLoad()) return;
    let cancelled=false;
    (async()=>{
      try{
        let found=null;
        const since=new Date(Date.now()-30*60000).toISOString();
        if(leadId){
          const {data}=await supabase.from("projects").select("id,name,address,created_at")
            .eq("lead_id",Number(leadId)).gte("created_at",since).order("created_at",{ascending:false}).limit(1);
          found=data?.[0]||null;
        } else {
          const ptr=JSON.parse(localStorage.getItem("cub_last_saved_project")||"null");
          if(ptr && ptr.id && Date.now()-ptr.at < 30*60000) found=ptr;
        }
        if(!found || cancelled) return;
        const who=found.name?` for ${found.name}`:"";
        const where=found.address?` at ${found.address}`:"";
        if(window.confirm(`You saved an estimate${who}${where} a few minutes ago.\n\nOpen that one? (Cancel starts a blank new estimate.)`)){
          navigate(`/project/${found.id}`,{replace:true});
        }
      }catch(e){}
    })();
    return ()=>{cancelled=true;};
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);

  function getDraftKey(id, address){
    const addrSlug = (address||"").trim().toLowerCase().replace(/[^a-z0-9]/g,"_").slice(0,40);
    return `draft_estimate_${id||"new"}${addrSlug?"_"+addrSlug:""}`;
  }
  function clearDraft(){
    try {
      const key = getDraftKey(selectedLeadId, projectAddress);
      localStorage.removeItem(key);
      localStorage.removeItem(ANON_DRAFT_KEY);
      // Also sweep any other drafts for this same lead (orphaned from address changes)
      const prefix = `draft_estimate_${selectedLeadId}`;
      for(let i=localStorage.length-1; i>=0; i--){
        const k = localStorage.key(i);
        if(k && k.startsWith(prefix)) localStorage.removeItem(k);
      }
    } catch(e){}
  }
  function loadDraft(key){try{const r=localStorage.getItem(key);return r?JSON.parse(r):null;}catch(e){return null;}}

  // ── UI state (which floor / which area was open) ─────────────────────────
  // This is separate from the draft/DB data above - it's purely "where was
  // the user looking" so that navigating away (Office/Drawings/etc.) and
  // coming back, or closing and reopening the app on the phone, restores
  // the same view instead of collapsing everything and jumping back to the
  // first floor. Keyed off the project id once one exists; falls back to
  // the lead id for a brand-new, not-yet-saved project.
  function getUIKey(){
    const id = projectId || savedProjectId;
    if(id) return `ui_state_${id}`;
    if(selectedLeadId) return `ui_state_new_${selectedLeadId}`;
    return "ui_state_anon_inprogress";
  }
  function loadUIState(){
    const key=getUIKey();
    if(!key) return null;
    try{ const r=localStorage.getItem(key); return r?JSON.parse(r):null; }catch(e){ return null; }
  }
  function saveUIState(patch){
    const key=getUIKey();
    if(!key) return;
    try{
      const cur=loadUIState()||{};
      localStorage.setItem(key, JSON.stringify({...cur,...patch}));
    }catch(e){}
  }

  function saveDraftNow(overrideAreas,overrideFloors){
    // In edit mode, changes are auto-saved directly to the DB — no need
    // for a localStorage draft, and creating one causes a duplicate entry
    // in the Estimates list that looks like a second copy of the project.
    if(isEditing) return;
    // Once the project exists in the database (savedProjectId), every change
    // is saved straight to it - a separate on-device draft would only show up
    // later as a bogus duplicate under "Drafts on this device".
    if(savedProjectId) return;
    // Don't save while a resumed draft is still loading. selectedLeadId and
    // projectAddress get set from the URL immediately, but floors/areas only
    // get restored from localStorage once the customer list finishes loading
    // (which can take a while on weak field signal). Saving in that window
    // would overwrite the real, already-saved data with the blank initial
    // state under the SAME key - silently wiping out real measurements.
    if(resumeMode && !draftRestored) return;
    // No customer picked yet (and maybe no address either) - still save,
    // just under the one shared "in-progress, unassigned" slot instead of
    // a customer-keyed one, so nothing typed gets lost while those get
    // filled in later. As soon as a customer IS attached, everything moves
    // over to the real per-customer key and the anon slot is cleared.
    // A draft with nothing in it (just a customer picked) is worse than no
    // draft: it looked newer than the real one and the Estimates list kept it
    // instead of the one with your address and measurements.
    {
      const a2 = overrideAreas||areas;
      const hasAreaData = Object.values(a2||{}).flat().some(a=>a && (a.area_type || Number(a.sqft)>0 || (a.measurements||[]).length>0));
      let hasNotes = false;
      try{ hasNotes = Object.values(crewNotes||{}).some(v=>typeof v==="string" && v.trim()); }catch(e){}
      if(!hasAreaData && !(projectAddress||"").trim() && !hasNotes) return;
    }
    const key = selectedLeadId ? getDraftKey(selectedLeadId, projectAddress) : ANON_DRAFT_KEY;
    try{
      localStorage.setItem(key,JSON.stringify({savedAt:new Date().toISOString(),selectedLeadId,projectName,projectAddress,crewNotes,floors:overrideFloors||floors,areas:overrideAreas||areas,editingProjectId:null}));
      if(!draftKey) setDraftKey(key);
      if(selectedLeadId){ try{ localStorage.removeItem(ANON_DRAFT_KEY); }catch(e){} }
    }catch(e){}
  }

  useEffect(()=>{
    const interval=setInterval(()=>{if(!wasSaved.current)saveDraftNow();},30000);
    return ()=>clearInterval(interval);
  },[selectedLeadId,projectName,projectAddress,crewNotes,floors,areas]);

  useEffect(()=>{ if(selectedLeadId) setDraftKey(getDraftKey(selectedLeadId, projectAddress)); },[selectedLeadId, projectAddress]);

  useEffect(()=>{
    if(resumeMode&&leadId&&leads.length>0&&!draftRestored){
      const key=getDraftKey(leadId, addressParam);
      const draft=loadDraft(key);
      if(draft){
        if(draft.crewNotes) setCrewNotes(draft.crewNotes);
        if(draft.floors?.length) setFloors(sortFloors([...new Set(draft.floors.filter(f=>f!=="Floor"))]));
        if(draft.areas){
          const merged={};
          const allFloors=[...new Set([...DEFAULT_FLOORS,...(draft.floors||[])])];
          allFloors.forEach(f=>{merged[f]=draft.areas[f]||[];});
          setAreas(merged);
        }
        if(draft.projectName) setProjectName(draft.projectName);
        if(draft.projectAddress) setProjectAddress(draft.projectAddress);
        setDraftRestored(true);
        const first=(draft.floors||[]).find(f=>(draft.areas?.[f]||[]).some(a=>a.area_type||a.sqft>0));
        if(first) setPendingFloor(first);
      }
      // Mark as "checked" regardless of whether a draft was actually found -
      // otherwise saving stays blocked forever if this exact key has nothing
      // to restore (e.g. the draft was saved under a slightly different key).
      setDraftRestored(true);
    }
  },[leads,resumeMode,leadId]);

  // Brand-new project, no customer/address picked yet (no leadId in the URL,
  // not a resume link). If there's an unassigned draft sitting in the anon
  // slot from an earlier visit, bring it back automatically.
  const anonRestoredRef = useRef(false);
  useEffect(()=>{
    if(isEditing || leadId || resumeMode) return;
    if(anonRestoredRef.current) return;
    anonRestoredRef.current = true;
    const draft = loadDraft(ANON_DRAFT_KEY);
    if(draft){
      if(draft.crewNotes) setCrewNotes(draft.crewNotes);
      if(draft.floors?.length) setFloors(sortFloors([...new Set(draft.floors.filter(f=>f!=="Floor"))]));
      if(draft.areas){
        const merged={};
        const allFloors=[...new Set([...DEFAULT_FLOORS,...(draft.floors||[])])];
        allFloors.forEach(f=>{merged[f]=draft.areas[f]||[];});
        setAreas(merged);
      }
      if(draft.projectName) setProjectName(draft.projectName);
      if(draft.projectAddress) setProjectAddress(draft.projectAddress);
      const first=(draft.floors||[]).find(f=>(draft.areas?.[f]||[]).some(a=>a.area_type||a.sqft>0));
      if(first) setPendingFloor(first);
    }
  },[isEditing, leadId, resumeMode]);

  useEffect(()=>{ if(pendingFloor){setActiveFloor(pendingFloor);setPendingFloor(null);} },[pendingFloor]);

  useEffect(()=>{
    if(!initialLoadDone.current) return; // still loading (or hasn't been re-armed yet) - don't flag unsaved changes
    setHasUnsavedChanges(true);
  },[areas, projectName, projectAddress, crewNotes, floors]);

  useEffect(()=>{
  function handler(e){
    if(hasUnsavedChanges){
      e.preventDefault();
      e.returnValue = "";
    }
  }
  window.addEventListener("beforeunload", handler);
  return ()=>window.removeEventListener("beforeunload", handler);
},[hasUnsavedChanges]);

  useEffect(()=>{
    supabase.auth.onAuthStateChange((event,session)=>{
      if(session){
        loadMaterials();
        supabase.from("customers").select("id,name,phone,address,email,company_name").order("name").limit(1000).then(({data})=>{if(data) setLeads(mergeInPendingLeads(data));});
      }
    });
    supabase.auth.getUser().then(async({data:{user}})=>{
      if(!user) return;
      const {data:cd}=await getMyCompany(user.id);
      if(!cd) return;
      loadPricing(cd.id);
      const {data:roles}=await supabase.from("cost_settings").select("*").eq("company_id",cd.id).eq("period","labor_role").order("sort_order");
      if(roles?.length){
        const filled=roles.map(r=>({role:r.name,hours:"8",days:"1",people:1,rate:Number(r.amount||0)}));
        while(filled.length<4) filled.push({role:"",hours:"8",days:"1",people:1,rate:0});
        setLaborRoles(filled);
      }
      const {data:fuel}=await supabase.from("cost_settings").select("*").eq("company_id",cd.id).eq("period","fuel").maybeSingle();
      if(fuel) setFuelRate(Number(fuel.amount||0.67));
      const {data:reps}=await supabase.from("sales_reps").select("*").eq("company_id",cd.id).eq("active",true).order("created_at");
      if(reps?.length) setSalesReps(reps);
      const {data:listRows}=await supabase.from("cost_settings").select("name,period").eq("company_id",cd.id)
        .in("period",["list_area_type","list_thick_opt","list_r_val","list_const_type","list_ladder_opt"]).order("sort_order");
      if(listRows?.length){
        const th=listRows.filter(r=>r.period==="list_thick_opt").map(r=>r.name);
        const rv=listRows.filter(r=>r.period==="list_r_val").map(r=>r.name);
        if(th.length) setDbThickOpts(th);
        if(rv.length) setDbRVals(rv);
        const at=listRows.filter(r=>r.period==="list_area_type").map(r=>r.name);
        if(at.length) setCompanyAreaTypes(at);
        const ct=listRows.filter(r=>r.period==="list_const_type").map(r=>r.name);
        if(ct.length) setDbConstTypes(ct);
        const lo=listRows.filter(r=>r.period==="list_ladder_opt").map(r=>r.name);
        if(lo.length) setDbLadderOpts(lo);
      }
    });
  },[]);

  function loadMaterials(newMaterial){
    if(newMaterial) setMaterials(prev=>[...prev,newMaterial]);
    supabase.from("materials").select("*").then(({data})=>{if(data) setMaterials(data);});
    // also refresh the dropdown list (Settings material list)
    supabase.auth.getUser().then(async({data:{user}})=>{
      if(!user) return;
      const {data:cd}=await getMyCompany(user.id);
      if(!cd) return;
      supabase.from("material_types").select("*").eq("company_id",cd.id).order("sort_order")
        .then(({data})=>{if(data) setMatTypesLive(data);});
    });
  }

  async function saveCustomAreaType(name){
    const base = companyAreaTypes.length ? companyAreaTypes : AREA_TYPES;
    if(!name||base.includes(name)) return;
    setCompanyAreaTypes([...base,name]);
    try{
      const {data:{user}}=await supabase.auth.getUser();
      if(!user) return;
      const {data:cd}=await getMyCompany(user.id);
      if(!cd) return;
      // period must match "list_area_type" — that's what Settings.jsx reads back out,
      // and what companyAreaTypes itself is loaded from, so this shows up in both
      // places immediately (previously this read from a different, mismatched
      // period on reload and never actually reached Settings).
      await supabase.from("cost_settings").insert([{
        company_id:cd.id, category:"Lists", name, period:"list_area_type",
        amount:0, sort_order: base.length,
      }]);
    }catch(e){}
  }

  // Same pattern as saveCustomAreaType, for the "✏️ type your own" thickness
  // and R-value inputs - these previously either saved to localStorage only
  // (never reaching Settings/other devices) or didn't save anywhere at all.
  async function saveCustomThickOpt(name){
    const base = dbThickOpts.length ? dbThickOpts : THICK_OPTS;
    if(!name||base.includes(name)) return;
    setDbThickOpts([...base,name]);
    try{
      const {data:{user}}=await supabase.auth.getUser();
      if(!user) return;
      const {data:cd}=await getMyCompany(user.id);
      if(!cd) return;
      await supabase.from("cost_settings").insert([{
        company_id:cd.id, category:"Lists", name, period:"list_thick_opt",
        amount:0, sort_order: base.length,
      }]);
    }catch(e){}
  }
  async function saveCustomRVal(name){
    const base = dbRVals.length ? dbRVals : R_VALS;
    if(!name||base.includes(name)) return;
    setDbRVals([...base,name]);
    try{
      const {data:{user}}=await supabase.auth.getUser();
      if(!user) return;
      const {data:cd}=await getMyCompany(user.id);
      if(!cd) return;
      await supabase.from("cost_settings").insert([{
        company_id:cd.id, category:"Lists", name, period:"list_r_val",
        amount:0, sort_order: base.length,
      }]);
    }catch(e){}
  }

  // Import areas from saved drawing measurements
  async function importFromDrawings(){
    const targetId = projectId || savedProjectId;
    if(!targetId){ alert("Save the estimate first, then import drawings."); return; }
    const {data:drawingAreas,error} = await supabase
      .from("drawing_areas").select("*").eq("project_id",targetId);
    if(error||!drawingAreas?.length){
      alert("No drawing measurements found for this project.\nGo to 📐 Drawings, trace the areas, and save them first.");
      return;
    }
    // Group by floor_name and merge into current areas state
    const imported = {};
    drawingAreas.forEach(da=>{
      const floor = da.floor_name||"Floor";
      if(!imported[floor]) imported[floor]=[];
      imported[floor].push({
        temp_id:Date.now()+Math.random(),
        floor, area_type:da.area_type||"", material:"", thickness_in:"", r_value:"", oc:"",
        sqft:Number(da.sqft||0), measurements:[], mh:"",ml:"",mq:"1",
        deduct_sqft:"",paint_sqft:"",price_override:"",phase:null,
        _collapsed:false, options:[], is_optional:false,
        _from_drawing:true,
      });
    });
    // Add floors that don't exist yet
    const newFloors=[...floors];
    Object.keys(imported).forEach(f=>{ if(!newFloors.includes(f)) newFloors.push(f); });
    setFloors(sortFloors(newFloors));
    // Prepend imported areas (collapse existing)
    setAreas(prev=>{
      const next={...prev};
      Object.entries(imported).forEach(([floor,newAreas])=>{
        const existing=(next[floor]||[]).map(a=>isAreaComplete(a)?{...a,_collapsed:true}:a);
        next[floor]=[...newAreas,...existing];
      });
      return next;
    });
    // Switch to the first imported floor
    const firstFloor=Object.keys(imported)[0];
    if(firstFloor) setActiveFloor(firstFloor);
    alert(`Imported ${drawingAreas.length} area${drawingAreas.length>1?"s":""} from drawings.\nNow assign material and R-value to each area.`);
  }

  function loadPricing(companyId){
    if(!companyId) return;
    supabase.from("material_costs").select("*").eq("company_id",companyId)
      .then(({data})=>{if(data) setMatCostsLive(data);});
    supabase.from("material_variants").select("*").eq("company_id",companyId)
      .then(({data})=>{if(data) setVariantsLive(data);});
    supabase.from("material_types").select("*").eq("company_id",companyId).order("sort_order")
      .then(({data})=>{if(data) setMatTypesLive(data);});
    supabase.from("material_products").select("*").eq("company_id",companyId).order("sort_order")
      .then(({data})=>{if(data) setMatProductsLive(data);});
  }

  function loadLeads(){
    supabase.from("customers").select("id,name,phone,address,email,company_name").order("name").limit(1000).then(({data,error})=>{
      if(error){console.error("leads error:",JSON.stringify(error));return;}
      if(data) setLeads(mergeInPendingLeads(data));
    });
  }

    useEffect(()=>{
      if(!projectId) return;
      async function loadProject(){
      setLoadingProject(true);
      // Suppress the autosave/unsaved-changes effects while we populate
      // state from the database below - otherwise loading a project's
      // existing data looks identical (to those effects) to a user
      // editing it, triggering an unnecessary phantom save moments after
      // simply opening the page to look at it.
      initialLoadDone.current = false;
      const {data:proj}=await supabase.from("projects").select("*").eq("id",projectId).single();
      if(!proj){setLoadingProject(false);return;}
      setProjectName(proj.name||""); setProjectAddress(proj.address||"");
      setLoadedUpdatedAt(proj.updated_at||null);
      logEvent(`Project loaded: "${proj.name||proj.address||projectId}" (status: ${proj.pipeline_status||"Draft"}, last updated: ${proj.updated_at||"unknown"})`);
      if(proj.lead_id) setSelectedLeadId(String(proj.lead_id));
      // Lock estimate if quote already sent
      const sentStatuses = ["Quote Ready","Proposal","Negotiation","Accepted","Job Scheduled","Completed","Sent to Office"];
      if(sentStatuses.includes(proj.pipeline_status)) setIsLocked(true);
      // Load crew notes / job info
      if(proj.crew_notes){
        try{
          const cn = typeof proj.crew_notes==="string" ? JSON.parse(proj.crew_notes) : proj.crew_notes;
          if(cn && typeof cn==="object") setCrewNotes(prev=>({...prev,...cn}));
        }catch(e){ console.error("crew_notes parse error",e); }
      }
      const {data:floorRows}=await supabase.from("floors").select("*").eq("project_id",projectId).order("order_index");
      if(!floorRows?.length){setLoadingProject(false);return;}
      const floorNames=sortFloors([...new Set(floorRows.map(f=>f.name).filter(f=>f!=="Floor"))]);
      const savedUIState = loadUIState();
      const restoredFloor = (savedUIState?.activeFloor && floorNames.includes(savedUIState.activeFloor))
        ? savedUIState.activeFloor : floorNames[0];
      setFloors(floorNames); setActiveFloor(restoredFloor);
      const {data:areaRowsRaw}=await supabase.from("areas").select("*").eq("project_id",projectId).order("order_index");
      let areaRows = areaRowsRaw;
      const areaIds=(areaRows||[]).map(a=>a.id);
      let segRows=[];
      if(areaIds.length){const {data:segs}=await supabase.from("segments").select("*").in("area_id",areaIds);segRows=segs||[];}
      // ── Two copies of the whole job ──────────────────────────────────────
      // Every save writes a brand-new set of floors/areas/measurements and only
      // then deletes the old set. If the phone is locked or switched away in
      // between (or two phones overlap), BOTH sets stay in the database: every
      // area shows twice, and one copy is collapsed to "total×1". The two sets
      // sit on different floor rows that share the same floor NAME. Keep only
      // one set: the one whose areas have their measurements saved (the most
      // complete), and if both are complete, the newest.
      {
        const byName = {};
        floorRows.forEach(f=>{ (byName[f.name]=byName[f.name]||[]).push(f); });
        const dropFloorIds = new Set();
        Object.values(byName).forEach(rows=>{
          if(rows.length<2) return;
          const scored = rows.map(f=>{
            const prim = (areaRows||[]).filter(a=>a.floor_id===f.id && (a.order_index%10===0));
            const withSeg = prim.filter(a=>segRows.some(sg=>sg.area_id===a.id)).length;
            return { f, cov: prim.length ? withSeg/prim.length : 0, n: prim.length, t: new Date(f.created_at||0).getTime()||0 };
          }).sort((x,y)=>(y.cov-x.cov)||(y.t-x.t)||(y.n-x.n));
          scored.slice(1).forEach(r=>dropFloorIds.add(r.f.id));
        });
        if(dropFloorIds.size){
          const dropAreaIds = (areaRows||[]).filter(a=>dropFloorIds.has(a.floor_id)).map(a=>a.id);
          areaRows = (areaRows||[]).filter(a=>!dropFloorIds.has(a.floor_id));
          segRows = segRows.filter(sg=>!dropAreaIds.includes(sg.area_id));
          logEvent(`Found two saved copies of this job - showing the complete one (hid ${dropAreaIds.length} duplicate area row(s))`);
          // Clean the database too, but only for copies older than 3 minutes - a
          // newer one could be another phone's save that is still in progress.
          const old = floorRows.filter(f=>dropFloorIds.has(f.id));
          const allOld = old.every(f=>f.created_at && Date.now()-new Date(f.created_at).getTime()>3*60*1000);
          if(allOld){
            (async()=>{
              try{
                if(dropAreaIds.length){
                  await supabase.from("segments").delete().in("area_id",dropAreaIds);
                  await supabase.from("areas").delete().in("id",dropAreaIds);
                }
                await supabase.from("floors").delete().in("id",[...dropFloorIds]);
              }catch(e){ console.error("duplicate-copy cleanup",e); }
            })();
          }
        }
      }
      const newAreas={};
      floorNames.forEach(f=>{newAreas[f]=[];});
      const sortedAreaRows=[...(areaRows||[])].sort((a,b)=>a.order_index-b.order_index);
      let primaryRows=sortedAreaRows.filter(a=>a.order_index%10===0||a.order_index===0);
      let secondaryRows=sortedAreaRows.filter(a=>a.order_index%10!==0&&a.order_index!==0);
      // If the phone was switched away / locked in the middle of an autosave, the
      // database can briefly hold a second, half-written copy of an area: same
      // floor, type, material and size, but with NO measurements saved. Showing
      // both made every area look duplicated (and a push to Board & Plaster then
      // copied the duplicates). Hide that empty twin (the next save removes it for good).
      {
        const hasSegs = id => segRows.some(s=>s.area_id===id);
        const sig = r => [r.floor_id, r.area_type||"", r.material||"", Math.round(Number(r.sqft||0)*100)].join("|");
        const withSegs = new Set(primaryRows.filter(r=>hasSegs(r.id)).map(sig));
        const orphans = primaryRows.filter(r=>!hasSegs(r.id) && Number(r.sqft)>0 && withSegs.has(sig(r)));
        if(orphans.length){
          const gone = new Set();
          orphans.forEach(o=>{
            gone.add(o.id);
            secondaryRows.filter(s=>s.floor_id===o.floor_id&&s.order_index>o.order_index&&s.order_index<o.order_index+10).forEach(s=>gone.add(s.id));
          });
          primaryRows = primaryRows.filter(r=>!gone.has(r.id));
          secondaryRows = secondaryRows.filter(r=>!gone.has(r.id));
          logEvent(`Hid ${orphans.length} half-saved duplicate area(s) on load`);
        }
      }
      const areaTypeOccurrence = {};
      primaryRows.forEach(a=>{
        const fl=floorRows.find(f=>f.id===a.floor_id);
        if(!fl) return;
        const combos=secondaryRows.filter(s=>s.floor_id===a.floor_id&&s.order_index>a.order_index&&s.order_index<a.order_index+10);
        const rawSegs=segRows.filter(s=>s.area_id===a.id).map(s=>({h:s.height,l:s.length,q:s.qty||1,sqft:s.sqft}));
        // If no segments saved (legacy bug), synthesize one so sqft/chips display
        const measurements=rawSegs.length>0?rawSegs:(a.sqft>0?[{h:a.sqft,l:1,q:1,sqft:a.sqft}]:[]);
        const mat_lines=[{id:1,material:a.material||"",thickness_in:a.thickness_in||"",r_value:a.r_value||"",oc:a.oc||""},...combos.map((s,i)=>({id:i+2,material:s.material||"",thickness_in:s.thickness_in||"",r_value:s.r_value||"",oc:s.oc||""}))];
        // Match the previously-open area by floor + area_type + occurrence
        // (see updateArea's "_collapsed" handler for why - not by a.id).
        const occKey = fl.name+"||"+(a.area_type||"");
        const occurrence = areaTypeOccurrence[occKey]||0;
        areaTypeOccurrence[occKey] = occurrence+1;
        const isSavedOpenArea = savedUIState?.openAreaFloor===fl.name
          && savedUIState?.openAreaType===(a.area_type||"")
          && savedUIState?.openAreaOccurrence===occurrence;
        const areaCard={temp_id:a.id,floor:fl.name,area_type:a.area_type,material:combos.length>0?"__combo__":(a.material||""),thickness_in:a.thickness_in||"",r_value:a.r_value||"",oc:a.oc||"",sqft:a.sqft||0,measurements,mh:"",ml:"",mq:"1",deduct_sqft:a.deduct_sqft||"",paint_sqft:a.paint_sqft||"",price_override:a.price_override||"",phase:a.phase||null,_collapsed:isSavedOpenArea?false:true,options:Array.isArray(a.options)?a.options:(typeof a.options==="string"?JSON.parse(a.options||"[]"):[]),mat_lines,is_optional:a.is_optional||false,optional_note:"",note:[...new Set([(a.note||"").trim(),(a.optional_note||"").trim()].filter(Boolean))].join(" — ")};
        if(newAreas[fl.name]) newAreas[fl.name].push(areaCard);
      });
      setAreas(newAreas);
      // Force leads reload if empty
      if(!leads.length) loadLeads();

        // Check for a pending draft for THIS existing project (resume mid-edit)
        if(resumeMode){
          const dKey=getDraftKey(String(proj.lead_id), proj.address||"");
          const draft=loadDraft(dKey);
          if(draft && draft.editingProjectId===projectId){
            if(draft.crewNotes) setCrewNotes(draft.crewNotes);
            if(draft.floors?.length) setFloors(sortFloors([...new Set(draft.floors.filter(f=>f!=="Floor"))]));
            if(draft.areas) setAreas(draft.areas);
            if(draft.projectName) setProjectName(draft.projectName);
            if(draft.projectAddress) setProjectAddress(draft.projectAddress);
            setDraftRestored(true);
          }
        }
        setLoadingProject(false);
    }
    loadProject();
  },[projectId]);

  // Re-arm the autosave/unsaved-changes effects only once loading has
  // fully finished and React has processed the resulting render - placed
  // AFTER those effects so, for the same render where loading completes,
  // they still see initialLoadDone as false (correctly suppressed) before
  // this flips it back for any real edit afterward.
  useEffect(()=>{
    if(!loadingProject) initialLoadDone.current = true;
  },[loadingProject]);

  useEffect(()=>{
    if(!isEditing&&selectedLeadId&&!draftRestored&&!resumeMode&&!savedProjectId){
      const key=getDraftKey(selectedLeadId, projectAddress);
      let draft=loadDraft(key);
      // Coming back to a blank page for this customer (no address typed yet):
      // look at every on-device draft for them and offer the one that has the
      // most work in it, whatever address it was saved under.
      if(!(projectAddress||"").trim()){
        try{
          const base=`draft_estimate_${selectedLeadId}`;
          let best=null, bestScore=-1;
          for(let i=0;i<localStorage.length;i++){
            const k=localStorage.key(i);
            if(!k || (k!==base && !k.startsWith(base+"_"))) continue;
            const d=loadDraft(k);
            if(!d || d.editingProjectId) continue;
            const n=Object.values(d.areas||{}).flat().filter(a=>a.area_type).length;
            const score=n*1000000000000 + new Date(d.savedAt||0).getTime();
            if(n>0 && score>bestScore){ best=d; bestScore=score; }
          }
          if(best) draft=best;
        }catch(e){}
      }
      if(draft){
        const age=Math.round((Date.now()-new Date(draft.savedAt).getTime())/60000);
        const areaCount=Object.values(draft.areas||{}).flat().filter(a=>a.area_type).length;
        if(areaCount>0&&window.confirm(`You have a draft from ${age} min ago with ${areaCount} area(s). Resume it?`)){
          if(draft.crewNotes) setCrewNotes(draft.crewNotes);
          if(draft.floors) setFloors(sortFloors([...new Set(draft.floors.filter(f=>f!=="Floor"))]));
          if(draft.areas) setAreas(draft.areas);
          if(draft.projectName) setProjectName(draft.projectName);
          if(draft.projectAddress) setProjectAddress(draft.projectAddress);
          setDraftRestored(true);
          const first=(draft.floors||[]).find(f=>(draft.areas?.[f]||[]).some(a=>a.area_type||a.sqft>0));
          if(first) setPendingFloor(first);
        }
      }
    }
  },[selectedLeadId]);

  useEffect(()=>{
    if(!isEditing){const t=setTimeout(()=>saveDraftNow(),1500);return()=>clearTimeout(t);}
  },[selectedLeadId,projectAddress,projectName]);

  useEffect(()=>{
    if(!isEditing&&leadId&&leads.length>0){
      const l=leads.find(l=>String(l.id)===String(leadId));
      if(l){
        setSelectedLeadId(String(l.id)); setProjectName(l.name||"");
        // Never copy customer address to job address — job site is different
      }
    }
  },[leadId,leads]);

  // materialMap now sources actual pricing from material_costs (Settings),
  // not materials.price_per_unit which is never populated by Settings and
  // always defaulted to 0 — that disconnect meant the live on-screen total
  // while editing could differ from the final saved quote total.
  const materialMap=useMemo(()=>{
    // ── Two-layer system (new): material_types + material_products ────────────
    if(matTypesLive.length>0){
      return Object.fromEntries(matTypesLive.map(t=>{
        const allProds = matProductsLive.filter(p=>p.material_type_id===t.id);
        // R-value lookup happens per-area at calc time; for the map we use the generic active product
        const prod = allProds.find(p=>p.is_active&&!p.r_value) || allProds.find(p=>p.is_active) || allProds[0];
        const nameL = t.name.toLowerCase();
        const rpi = t.r_per_inch ? Number(t.r_per_inch)
          : t.unit==="board_ft" ? (nameL.includes("closed")?6.8:nameL.includes("open")?3.75:null)
          : t.unit==="bag" ? (nameL.includes("cellulose")||nameL.includes("blown")?3.5:null)
          : null;
        const sellPrice = prod ? Number(prod.cost_per_unit||0) : 0;
        return [t.name, {
          name:t.name, unit:t.unit||"sqft",
          price_per_unit:sellPrice,
          coverage_factor:prod?Number(prod.coverage_factor||1):1,
          r_per_inch:rpi,
          // Store all products so per-area R-value lookup works
          allProducts: allProds,
        }];
      }));
    }
    // ── Legacy system (fallback): material_costs ───────────────────────────────
    const costMap=Object.fromEntries(matCostsLive.map(m=>[m.material_name,m]));
    return Object.fromEntries(materials.map(m=>{
      const mc=costMap[m.name];
      const sellPrice=mc ? Number(mc.cost_per_unit||0) : Number(m.price_per_unit||0);
      return [m.name, { name:m.name, unit: mc?mc.unit:m.unit, price_per_unit: sellPrice, coverage_factor: mc?Number(mc.coverage_factor||1):1,
        r_per_inch: mc&&mc.r_per_inch ? Number(mc.r_per_inch)
          : mc?.unit==="board_ft" ? (
              m.name.toLowerCase().includes("closed") ? 6.8
            : m.name.toLowerCase().includes("open")   ? 3.75
            : null)
          : null }];
    }));
  },[matTypesLive, matProductsLive, materials, matCostsLive]);
  const variantMap=useMemo(()=>Object.fromEntries(
    variantsLive.map(v=>[`${v.material_name}|${v.r_value}`.toLowerCase(), v])
  ),[variantsLive]);
  const selectedLead=leads.find(l=>String(l.id)===String(selectedLeadId));

  function floorTotal(floor){return(areas[floor]||[]).filter(a=>!a.is_optional).reduce((s,a)=>s+getAreaTotalCost(a,materialMap,variantMap),0);}
  const projectTotal=floors.reduce((s,f)=>s+floorTotal(f),0);

  function addFloor(){
    const name=newFloorName.trim();if(!name)return;
    if(floors.includes(name)){alert(`"${name}" already exists.`);return;}
    setFloors(p=>sortFloors([...p,name]));setAreas(p=>({...p,[name]:[]}));
    setActiveFloor(name);setNewFloorName("");setAddingFloor(false);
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

  // When connection returns, save any pending changes to the DB
  useEffect(()=>{
    const handleOnline = ()=>{
      flushQueue();
      const targetId = projectId || savedProjectId;
      // Retry for BOTH: updates to an existing project (targetId set) AND
      // brand-new jobs that were created entirely offline (no targetId yet,
      // but the user has an in-progress draft with unsaved changes).
      if(selectedLeadId && (targetId || hasUnsavedChanges)) saveProject({silent:true});
    };
    window.addEventListener("online", handleOnline);
    return ()=>window.removeEventListener("online", handleOnline);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[projectId, savedProjectId, selectedLeadId, hasUnsavedChanges]);

  function addArea(floor){
    setAreas(prev=>{
      const ex=prev[floor]||[];
      const hasIncomplete=ex.some(a=>!isAreaComplete(a));
      if(hasIncomplete) return prev;
      // Collapse all existing areas first
      const collapsed=ex.map(a=>isAreaComplete(a)?{...a,_collapsed:true}:a);
      // Copy defaults from the most recent area but start fresh for measurements
      const last=collapsed[0]; // take from first (top) since that's most recent
      const n=last
        ?{...last,temp_id:Date.now(),sqft:0,measurements:[],mh:"",ml:"",mq:"1",deduct_sqft:"",paint_sqft:"",price_override:"",phase:null,_collapsed:false,options:[],is_optional:false,note:"",optional_note:""}
        :{temp_id:Date.now(),floor,area_type:"",material:"",thickness_in:"",r_value:"",oc:"",sqft:0,measurements:[],mh:"",ml:"",mq:"1",deduct_sqft:"",paint_sqft:"",price_override:"",phase:null,_collapsed:false,options:[],is_optional:false};
      // Prepend — new area appears at the top of the list
      return {...prev,[floor]:[n,...collapsed]};
    });
    // Scroll area list to top so new card is immediately visible
    setTimeout(()=>{ areaListRef.current?.scrollTo({top:0,behavior:"smooth"}); }, 60);
  }

  function updateArea(floor,idx,field,value){
    setAreas(prev=>{
      const upd=[...(prev[floor]||[])];
      const existing=prev[floor][idx]||{};
      upd[idx]={...existing,[field]:value};
      if(field!=="options") upd[idx].options=existing.options||[];
      if(selectedLeadId) saveDraftNow({...prev,[floor]:upd});
      if(field==="area_type"){
        const match=Object.values(prev).flat().reverse().find(a=>a.area_type===value&&a.material&&a.material!=="__custom_mat__");
        if(match) upd[idx]={...upd[idx],material:match.material,thickness_in:match.thickness_in,r_value:match.r_value,oc:match.oc,mat_lines:match.mat_lines?match.mat_lines.map(ml=>({...ml})):undefined,options:existing.options||[]};
      }
      // Phase logic
      if(field==="phase"){
        if(value==="__clear_all__"){
          // Customer changed mind — remove ALL phases from entire job
          const cleared = {};
          Object.keys(prev).forEach(f=>{
            cleared[f]=(prev[f]||[]).map(a=>({...a,phase:null}));
          });
          return cleared;
        }
        if(value===1){
          // Set this area as Phase 1; all unphased areas become Phase 2
          const newState = {...prev,[floor]:upd};
          Object.keys(newState).forEach(f=>{
            newState[f]=(newState[f]||[]).map((a,i)=>
              (f===floor&&i===idx) ? a : (a.phase?a:{...a,phase:2})
            );
          });
          return newState;
        }
      }
      // When an area is expanded (un-collapsed), move it to position 0
      // so it's always at the top — important for mobile where the screen
      // is small and you need to see the active area without scrolling.
      // Also collapse every OTHER area on this floor (accordion behavior) -
      // having several areas open at once made it easy to lose track of
      // which one you were actually editing.
      if(field==="_collapsed" && value===false){
        // Identify the area by CONTENT (floor + area_type + which repeat of
        // that type), not database id - every autosave fully deletes and
        // re-inserts all area rows with brand new ids (see saveProjectInner
        // below), so an id captured here would already be stale the moment
        // any edit autosaves, which is why this kept failing to restore.
        const priorList = prev[floor]||[];
        const thisType = priorList[idx]?.area_type||"";
        const occurrence = priorList.slice(0, idx).filter(a=>(a.area_type||"")===thisType).length;
        const area={...upd.splice(idx,1)[0], _collapsed:false};
        upd.forEach((a,i)=>{ upd[i] = {...a, _collapsed:true}; });
        upd.unshift(area);
        saveUIState({ openAreaFloor: floor, openAreaType: thisType, openAreaOccurrence: occurrence });
        setTimeout(()=>{ areaListRef.current?.scrollTo({top:0,behavior:"smooth"}); }, 60);
      }
      if(field==="_collapsed" && value===true){
        saveUIState({ openAreaFloor: null, openAreaType: null, openAreaOccurrence: null });
      }
      return {...prev,[floor]:upd};
    });
  }

  function deleteArea(floor,idx){
    const area = areas[floor]?.[idx];
    // If there's real data in it (material, R-value, measurements already
    // entered), confirm first - an accidental tap on delete otherwise wipes
    // out everything with no way back. Uses an in-app dialog, not
    // window.confirm() - that native popup gets silently blocked/auto-
    // dismissed in some mobile/PWA contexts, which made delete look broken.
    if(area && isAreaComplete(area)){
      setDeleteConfirmInfo({floor, idx, area});
      return;
    }
    setAreas(prev=>({...prev,[floor]:prev[floor].filter((_,i)=>i!==idx)}));
  }
  function confirmDeleteArea(){
    if(!deleteConfirmInfo) return;
    const {floor, idx} = deleteConfirmInfo;
    setAreas(prev=>({...prev,[floor]:prev[floor].filter((_,i)=>i!==idx)}));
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
        [toFloor]: [...(prev[toFloor]||[]), {...area, temp_id:area.temp_id||Date.now()}],
      };
    });
  }

  // Duplicates an area's material/thickness/R-value/combo/options to one or
  // more other floors, but clears the measurements/sqft so each floor gets
  // its own numbers - for jobs where the same spec repeats across several
  // floors and only the measurements actually change.
  function copyAreaToFloors(fromFloor, idx, toFloors){
    if(!toFloors || toFloors.length===0) return;
    setAreas(prev=>{
      const source = prev[fromFloor]?.[idx];
      if(!source) return prev;
      const next = {...prev};
      toFloors.forEach((toFloor,i)=>{
        const copy = {
          ...source,
          temp_id: Date.now()+i+1,
          measurements: [],
          sqft: 0,
          mh: "", ml: "", mq: "1",
          deduct_sqft: "",
          paint_sqft: "",
          price_override: "",
          note: "",           // area-specific note shouldn't carry over
          optional_note: "",  // same reasoning - was missed alongside `note`
          is_optional: false, // "customer choice" status is per-area, not part of the spec
          phase: null,        // phase/scheduling is per-area too
          _collapsed: false, // opens ready for the measurements to be typed in
        };
        next[toFloor] = [...(next[toFloor]||[]), copy];
      });
      return next;
    });
  }

  async function saveNewCustomer(form){
    if(!form.name||!form.name.trim()){ alert("Name is required."); return; }
    // Offline: can't insert a real customer row without a round-trip, so
    // keep it on this device under a temporary "local_..." id and let it
    // flow through the exact same areas/floors/save/autosave machinery as
    // a real customer. resolvePendingCustomerIfNeeded() swaps it for a
    // real database id the moment a save actually reaches the server
    // (manual Save while online, or automatically via the "online" event
    // listener once signal returns) - never here, so there's only ever
    // one place that creates the real row, and no risk of creating it
    // twice.
    if(!navigator.onLine){
      const localId = "local_"+Date.now()+"_"+Math.random().toString(36).slice(2);
      const pending = loadPendingCustomers();
      pending[localId] = { name:form.name||"", phone:form.phone||"", company_name:form.company_name||"", email:form.email||"", address:form.address||"" };
      savePendingCustomers(pending);
      setLeads(prev=>[{ id:localId, name:form.name||"", phone:form.phone||"", company_name:form.company_name||"", email:form.email||"", address:form.address||"", _pendingOffline:true }, ...prev]);
      setSelectedLeadId(localId);
      setProjectName(form.name||"");
      alert("You're offline — this customer is saved on this device and will be created on the server automatically once you're back online. You can keep going with the address and measurements now.");
      return;
    }
    let companyId=null;
    try{const {data:{user}}=await supabase.auth.getUser();const {data:cd}=await getMyCompany(user.id);companyId=cd?.id||null;}catch(e){}
    if(!companyId){alert("Could not find your company. Check your connection and try again.");return;}
    const {data,error}=await supabase.from("customers").insert([{name:form.name||"",phone:form.phone||"",company_name:form.company_name||"",email:form.email||"",address:form.address||"",status:"New",estimate_amount:0,company_id:companyId}]).select().single();
    if(error){alert("Could not save customer: "+(error.message||JSON.stringify(error)));return;}
    if(data){loadLeads();setSelectedLeadId(String(data.id));setProjectName(data.name||"");/* keep existing address — only blank if nothing entered yet */}
  }

  // Real synchronous lock - resolving the same pending customer twice
  // (e.g. the "online" listener firing while a manual Save is already
  // resolving it) must never create two database rows for one offline
  // customer.
  const resolvingCustomerRef = useRef(false);
  // Turns a "local_..." pending customer into a real database row, now
  // that there's a connection. Returns the id to actually use for this
  // save - the real one if it just created it (or another in-flight call
  // already did), or the original id unchanged if there was nothing
  // pending to resolve.
  async function resolvePendingCustomerIfNeeded(leadId){
    if(!isPendingLeadId(leadId)) return leadId;
    if(resolvingCustomerRef.current){
      // Another call is already creating this customer - wait for it
      // instead of racing a second insert.
      while(resolvingCustomerRef.current) await new Promise(r=>setTimeout(r,150));
      return isPendingLeadId(selectedLeadId) ? leadId : selectedLeadId;
    }
    resolvingCustomerRef.current = true;
    try{
      const pending = loadPendingCustomers();
      const form = pending[leadId];
      if(!form) return leadId; // already resolved by another call, or nothing to do
      let companyId=null;
      try{const {data:{user}}=await supabase.auth.getUser();const {data:cd}=await getMyCompany(user.id);companyId=cd?.id||null;}catch(e){}
      if(!companyId) throw new Error("Could not find your company. Check your connection and try again.");
      const {data,error}=await supabase.from("customers").insert([{name:form.name||"",phone:form.phone||"",company_name:form.company_name||"",email:form.email||"",address:form.address||"",status:"New",estimate_amount:0,company_id:companyId}]).select().single();
      if(error) throw error;
      delete pending[leadId];
      savePendingCustomers(pending);
      const realId = String(data.id);
      setLeads(prev=>prev.map(l=>String(l.id)===String(leadId)?{...l,id:realId,_pendingOffline:false}:l));
      if(String(selectedLeadId)===String(leadId)) setSelectedLeadId(realId);
      return realId;
    } finally {
      resolvingCustomerRef.current = false;
    }
  }

  // Edits the ALREADY-SELECTED customer's own record (name/phone/email/
  // company) right from inside the estimate - this is the actual client
  // record shared across every job they have, not just this project, so
  // the change shows up everywhere they're referenced (Clients list, other
  // trades' estimates, etc.), same as editing them from the Clients page.
  async function updateCustomer(id, fields){
    const payload = { name:fields.name||"", phone:fields.phone||"", email:fields.email||"", company_name:fields.company_name||"" };
    // Still a local-only customer (not synced yet) - just update it where
    // it actually lives right now instead of trying to reach the server.
    if(isPendingLeadId(id)){
      const pending = loadPendingCustomers();
      if(pending[id]){ pending[id] = {...pending[id], ...payload}; savePendingCustomers(pending); }
      setLeads(prev=>prev.map(l=>String(l.id)===String(id)?{...l,...payload}:l));
      return;
    }
    const { error } = await supabase.from("customers").update(payload).eq("id", id);
    if(error){ alert("Could not save customer changes: "+(error.message||JSON.stringify(error))); return; }
    setLeads(prev=>prev.map(l=>String(l.id)===String(id)?{...l,...payload}:l));
  }

  async function calculateJobPrice(companyId,allAreas,totalSqft){
    const [{data:matCosts},{data:variants},{data:overheadCosts},{data:consumables}]=await Promise.all([
      supabase.from("material_costs").select("*").eq("company_id",companyId),
      supabase.from("material_variants").select("*").eq("company_id",companyId),
      supabase.from("cost_settings").select("*").eq("company_id",companyId).not("period","eq","job_consumable"),
      supabase.from("cost_settings").select("*").eq("company_id",companyId).eq("period","job_consumable"),
    ]);
    const matCostMap={};(matCosts||[]).forEach(m=>{matCostMap[m.material_name]=m;});
    // variant key ignores facing (areas don't currently track it) — matches on material+thickness+R-value
    const variantMap={};(variants||[]).forEach(v=>{variantMap[`${v.material_name}|${v.r_value}`.toLowerCase()]=v;});
    const TM={"2x4":3.5,"2x6":5.5,"2x8":7.25,"2x10":9.25,"2x12":11.25,"I-joist":11.875};
    let materialCost=0;
    const overriddenAreaIds=new Set();
    allAreas.forEach(a=>{
      // Per-job manual price override — counted once per area even though
      // combo areas appear here once per mat_line.
      if(a.price_override && Number(a.price_override)>0){
        const areaKey=a.id||a.temp_id;
        if(areaKey && overriddenAreaIds.has(areaKey)) return;
        if(areaKey) overriddenAreaIds.add(areaKey);
        materialCost+=(a.sqft||0)*Number(a.price_override);
        return;
      }
      const variantKey=`${a.material}|${a.r_value}`.toLowerCase();
      const variant=variantMap[variantKey];
      if(variant){
        // discrete per-thickness/R-value product (batt, rigid foam sheet) — priced flat per sqft
        materialCost+=(a.sqft||0)*Number(variant.cost_per_sqft||0)*(1+Number(variant.markup_pct||0)/100);
        return;
      }
      const mc=matCostMap[a.material];if(!mc)return;
      const matNameL=(a.material||"").toLowerCase();
      const rpi = mc.r_per_inch>0 ? Number(mc.r_per_inch)
        : mc.unit==="board_ft" ? (matNameL.includes("closed")?6.8:matNameL.includes("open")?3.75:0)
        : mc.unit==="bag" ? (matNameL.includes("cellulose")||matNameL.includes("blown")?3.5:0)
        : 0;
      const thick = (rpi>0 && a.r_value)
        ? parseRValueNumber(a.r_value)/rpi
        : (TM[a.thickness_in]||0);
      let qty=mc.unit==="board_ft"?(a.sqft||0)*thick:mc.unit==="bag"?Math.ceil(((a.sqft||0)*thick)/(mc.coverage_factor||1)):(a.sqft||0);
      materialCost+=qty*Number(mc.cost_per_unit||0);
    });
    const overheadCost=(overheadCosts||[]).reduce((s,c)=>s+Number(c.amount||0),0)/20;
    const consumableCost=(consumables||[]).reduce((s,c)=>s+Number(c.amount||0)*(totalSqft>0?totalSqft/1000:1),0);
    const totalCost=materialCost+overheadCost+consumableCost;const margin=30;
    return {material_cost:Math.round(materialCost*100)/100,overhead_cost:Math.round(overheadCost*100)/100,labor_cost:0,final_price:Math.round(totalCost*(1+margin/100)*100)/100,profit_margin_pct:margin,grand_total:Math.round(totalCost*(1+margin/100)*100)/100};
  }

  async function saveOptionsOnly(){
    if(saving)return;setSaving(true);
    try{
      const {data:existingAreas}=await supabase.from("areas").select("id,area_type,sqft,floor_id,order_index").eq("project_id",savedProjectId||projectId).order("order_index");
      if(!existingAreas?.length){setSaving(false);return;}
      for(const floor of floors){for(const a of(areas[floor]||[])){if(!isAreaComplete(a))continue;const match=existingAreas.find(ea=>ea.area_type===a.area_type&&Math.abs(ea.sqft-a.sqft)<0.01);if(match&&(a.options||[]).length>0)await supabase.from("areas").update({options:a.options||[]}).eq("id",match.id);}}
      setSaved(true);setTimeout(()=>setSaved(false),2000);
    }catch(err){alert("Error saving options: "+err.message);}
    setSaving(false);
  }

  // Auto-commit any measurement that's typed in but not yet tapped ✓
  // Prevents data loss when user saves without committing pending inputs
  function commitPendingMeasurements(areasState){
    const result={};
    let changed=false;
    Object.entries(areasState).forEach(([floor,floorAreas])=>{
      result[floor]=(floorAreas||[]).map(area=>{
        const h=parseFloat(area.mh)||0;
        const l=parseFloat(area.ml)||0;
        const q=parseFloat(area.mq)||1;
        if(h&&l){
          changed=true;
          const rowSqft=Math.round(h*l*q*100)/100;
          const meas=[...(area.measurements||[]),{h,l,q,sqft:rowSqft}];
          const d=parseFloat(area.deduct_sqft)||0;
          const total=Math.max(0,Math.round(meas.reduce((s,m)=>s+m.sqft,0)-d)*100)/100;
          return {...area,measurements:meas,sqft:total,mh:"",ml:"",mq:"1"};
        }
        return area;
      });
    });
    return changed ? result : areasState; // return the SAME reference when nothing changed, so setAreas(...) below is a no-op and doesn't retrigger the autosave effect
  }

  async function saveProject(opts={}) {
    if(savingRef.current){ logEvent("Save skipped: another save already in progress"); return; }
    savingRef.current = true;
    try {
      await saveProjectInner(opts);
    } finally {
      savingRef.current = false;
    }
  }

  async function saveProjectInner({silent=false}={}) {
  logEvent(`Save requested (${silent?"auto/silent":"manual button"})`);
  if(!selectedLeadId){ logEvent("Save blocked: no customer selected"); if(!silent) alert("Please select or register a customer before saving."); return; }
  const hasAreas = floors.some(f=>(areas[f]||[]).some(a=>a.area_type));
  // Auto-commit any in-progress measurement inputs before saving
  const committedAreas = commitPendingMeasurements(areas);
  // Also update state so UI reflects the committed measurements
  setAreas(committedAreas);
  if(!hasAreas){ logEvent("Save blocked: no areas entered yet"); if(!silent) alert("Add at least one area before saving."); return; }
  // Offline: don't even attempt the network round-trip (avoids a raw fetch-error
  // alert and, for brand-new jobs, a failed insert that never gets retried).
  // Everything is already being auto-saved to localStorage as you work; the
  // "online" listener below will call saveProject() again once signal returns.
  if(!navigator.onLine){
    logEvent("Save deferred: offline - saved locally only, will retry when signal returns");
    saveDraftNow(committedAreas, floors);
    setHasUnsavedChanges(true);
    if(!silent) alert("You're offline — this job is saved on this device and will upload automatically once you're back online.");
    return;
  }
  if(!silent) setSaving(true);
  try {
    // If this job's customer was created offline, it only exists on this
    // device under a temporary id - turn it into a real database row now
    // that we're actually online, and use THAT id for everything below
    // (not selectedLeadId directly, since the state update from resolving
    // it hasn't necessarily landed in this closure yet).
    let effectiveLeadId = selectedLeadId;
    if(isPendingLeadId(effectiveLeadId)){
      try{ effectiveLeadId = await resolvePendingCustomerIfNeeded(effectiveLeadId); }
      catch(err){
        if(!silent) alert("Couldn't create this customer on the server yet: "+(err.message||JSON.stringify(err))+"\nStill saved on this device - will retry automatically.");
        if(!silent) setSaving(false);
        return;
      }
    }
    const {data:{user}} = await supabase.auth.getUser();
    const {data:cd} = await getMyCompany(user.id);
    const companyId = cd?.id||null;
    if(!companyId){ if(!silent){ alert("Could not find your company. Check your connection and try again."); setSaving(false); } return; }

    // Independent text snapshot of the current measurements, stored
    // directly on the project row - NOT dependent on the areas/floors
    // tables at all, so it survives even if something goes wrong with
    // those tables later in this same save. Written first (as part of
    // the very first database write in either path below), before
    // anything risky happens.
    function buildMeasurementSnapshot(){
      const lines = [];
      lines.push(`${projectName||""}`.trim());
      lines.push(`${projectAddress||""}`);
      lines.push(`Saved: ${new Date().toLocaleString()}`);
      lines.push("");
      floors.forEach(floor=>{
        // Include ANY area with an area_type set, even if it's still
        // in progress (materials picked but no measurements entered yet) -
        // otherwise an in-progress area is silently missing from the one
        // backup you have of it, right when you'd need it most.
        const floorAreas = (committedAreas[floor]||[]).filter(a=>a.area_type);
        if(!floorAreas.length) return;
        lines.push(floor.toUpperCase());
        floorAreas.forEach(a=>{
          const mls=(a.mat_lines&&a.mat_lines.length>0)?a.mat_lines:[{material:a.material||"",thickness_in:a.thickness_in||"",r_value:a.r_value||""}];
          const hasSqft = (a.sqft>0)||(a.measurements?.length>0);
          const flag = !hasSqft ? " — ⚠ INCOMPLETE, not yet measured" : "";
          const thick = mls[0]?.thickness_in || "";
          const specs = mls.map(ml=>[ml.material,formatRValue(ml.r_value)].filter(Boolean).join(" ")).filter(Boolean);
          const spec = mls.length>1
            ? [thick,"Combo:",specs.join(" + ")].filter(Boolean).join(" ")
            : [thick,specs[0]].filter(Boolean).join(" ");
          lines.push(`  ${a.area_type} — ${spec||"(no material chosen yet)"} — ${a.sqft||0} ft²${a.is_optional?" (Optional)":""}${flag}`);
          if(a.note&&a.note.trim()) lines.push(`    📝 ${a.note.trim()}`);
        });
      });
      // ⚡ Sub-options ("+ Add Option" alternates) - these were missing from
      // the backup snapshot entirely, same gap as the office email had.
      const snapshotSubOpts = floors.flatMap(floor=>
        (committedAreas[floor]||[]).filter(a=>a.area_type).flatMap(a=>{
          try{
            const opts = Array.isArray(a.options)?a.options:(typeof a.options==="string"?JSON.parse(a.options||"[]"):[]);
            return (opts||[]).filter(o=>o.material||o.label).map((o,oi)=>({...o,_area:a,_floor:floor,_oi:oi}));
          }catch(e){ return []; }
        })
      );
      if(snapshotSubOpts.length){
        lines.push("");
        lines.push("SUB-OPTIONS (PRICE SEPARATELY)");
        snapshotSubOpts.forEach(o=>{
          const optMls=(o.mat_lines||[]).length>0?o.mat_lines:[{material:o.material||"",thickness_in:o.thickness_in||o._area?.thickness_in||"",r_value:o.r_value||o._area?.r_value||""}];
          const matLabel=(optMls.length>1?[optMls[0]?.thickness_in,"Combo:",optMls.map(ml=>[ml.material,formatRValue(ml.r_value)].filter(Boolean).join(" ")).join(" + ")].filter(Boolean).join(" "):[optMls[0]?.thickness_in,optMls[0]?.material,formatRValue(optMls[0]?.r_value)].filter(Boolean).join(" "));
          const optTotalR = optMls.reduce((sum,ml)=>{
            const r = parseInt((ml.r_value||"").replace(/\D/g,""))||0;
            return sum+r;
          },0);
          lines.push(`  *${(o.label||"").toUpperCase()}* — ${o._floor} — ${o._area.area_type}`);
          lines.push(`    ${matLabel}${optTotalR>0?` (Total R${optTotalR})`:""} - ${o._area.sqft||0} ft²`);
          if(o.note) lines.push(`    📝 ${o.note}`);
        });
      }
      return lines.join("\n");
    }

    // ── EDIT MODE: update existing project ──
    const targetProjectId = projectId || savedProjectId;
    if(targetProjectId){
     const allComplete = floors.every(f=>(areas[f]||[]).every(a=>!a.area_type||isAreaComplete(a)));
     const {data:currentProj} = await supabase.from("projects").select("pipeline_status").eq("id",targetProjectId).single();

     const uniqueFloors = [...new Set(floors)];
     const willHaveAnyAreas = uniqueFloors.some(floor=>
       (committedAreas[floor]||[]).some(a=>a.area_type)
     );
     // CRITICAL SAFETY CHECK: refuse to proceed at all unless there's real
     // data to save. Checked before anything else is touched.
     if(!willHaveAnyAreas){
       logEvent("⛔ SAFETY CHECK FAILED: would delete all data with nothing to replace it - save aborted, nothing touched");
       setSaving(false);
       alert("Something went wrong: this save would have removed ALL existing measurements for this job with nothing to replace them. Nothing was changed — please reload the page and re-check your data before saving again. If your measurements are missing after reloading, stop and get help before saving.");
       return;
     }
     logEvent(`Safety check passed - ${uniqueFloors.length} floor(s) have data to save`);

     // CONFLICT CLAIM: atomically "claim" the right to save by updating
     // projects.updated_at conditioned on it still matching what THIS
     // session last loaded. This is a real lock, not just a check - the
     // conditional UPDATE is one statement, so Postgres itself guarantees
     // only ONE of two concurrent saves can match the old value and win.
     // -----------------------------------------------------------------
     // DANGEROUS BUG THIS REPLACES: the previous code did a plain SELECT,
     // compared timestamps in JS, and only THEN proceeded - with a real
     // gap between "check" and "act". If two saves overlapped (two tabs,
     // a backgrounded phone tab waking back up, an offline save retrying
     // at the same moment as a fresh one), BOTH could pass the check,
     // BOTH would then insert a full new set of floors/areas/segments for
     // the entire job (every floor, not just the one being edited), and
     // each save only deleted the "old" rows IT personally fetched before
     // either insert happened. Net result: both full new sets survived as
     // permanent duplicates - exactly the doubled areas (one copy with
     // real measurements, one collapsed to a flattened "total×1" when its
     // segments didn't survive the race) that showed up across every
     // floor. The claim below closes that window completely: only the
     // save that wins the atomic update is allowed to insert/delete at all.
     const claimedAt = new Date().toISOString();
     async function tryClaim(expectPrevUpdatedAt){
       let q = supabase.from("projects").update({updated_at:claimedAt}).eq("id",targetProjectId);
       if(expectPrevUpdatedAt) q = q.eq("updated_at", expectPrevUpdatedAt);
       const {data, error} = await q.select("id");
       if(error) throw error;
       return !!(data && data.length>0);
     }
     let claimed = await tryClaim(loadedUpdatedAt||null);
     if(!claimed){
       const { data:latestProj } = await supabase.from("projects").select("updated_at").eq("id",targetProjectId).maybeSingle();
       logEvent(`⛔ CONFLICT DETECTED (${silent?"silent autosave":"manual save"}): server shows ${latestProj?.updated_at}, this session expected ${loadedUpdatedAt}`);
       if(silent){
         // Never interrupt the user for a background autosave - just skip
         // this attempt silently and let the next timer tick (or their
         // next manual Save) re-check.
         setSaving(false);
         setHasUnsavedChanges(true);
         return;
       }
       const keepMine = window.confirm(
         "This job was updated elsewhere (another tab or device) since you opened it here.\n\n" +
         "Press OK to SAVE YOUR CHANGES from this screen anyway (this will overwrite whatever was saved elsewhere).\n\n" +
         "Press Cancel to back out without saving, so you can reload and see the other version instead - but anything you typed here that isn't saved yet will be lost when you reload."
       );
       if(!keepMine){
         setSaving(false);
         setHasUnsavedChanges(true);
         return;
       }
       // User chose to keep their own local changes - claim unconditionally
       // now (they explicitly chose to overwrite), then fall through to save.
       logEvent("User chose to keep local changes and overwrite the other device's save");
       claimed = await tryClaim(null);
       if(!claimed) throw new Error("Could not save: project row not found.");
     } else {
       logEvent("Conflict check passed - no newer save from elsewhere (save claimed atomically)");
     }
     // From here on, THIS save - and only this save - owns the row. Any
     // other save attempt (this tab or another) will fail its own claim
     // the moment it tries, because updated_at no longer matches what it
     // last loaded.
     setLoadedUpdatedAt(claimedAt);

     // ARCHITECTURE: insert the NEW floors/areas/segments FIRST, fully
     // confirmed successful, and only THEN delete the OLD ones - never the
     // other way around. Previously this deleted old data first and
     // re-inserted after; if the insert failed partway (for any reason -
     // a bug, a transient database error, anything), the delete had
     // already gone through and the old data was simply gone. With this
     // order, the worst any failure can do is leave old and new data
     // both present temporarily (annoying, fully recoverable) - it can
     // never result in zero data.
     const { data:oldAreaRows, error:oldAreaSelErr } = await supabase.from("areas").select("id").eq("project_id",targetProjectId);
     if(oldAreaSelErr) throw oldAreaSelErr;
     const { data:oldFloorRows, error:oldFloorSelErr } = await supabase.from("floors").select("id").eq("project_id",targetProjectId);
     if(oldFloorSelErr) throw oldFloorSelErr;
     const oldAreaIds = (oldAreaRows||[]).map(a=>a.id);
     const oldFloorIds = (oldFloorRows||[]).map(f=>f.id);

     // insert NEW floors — old ones still exist untouched at this point
     const {data:floorRows, error:floorInsErr} = await supabase.from("floors").insert(
       uniqueFloors.map((name,i)=>({project_id:targetProjectId,name,order_index:i+1,company_id:companyId}))
     ).select();
     if(floorInsErr) throw floorInsErr; // old data still 100% intact
     const floorMap={};
     (floorRows||[]).forEach(f=>{floorMap[f.name]=f.id;});
     const newFloorIds = (floorRows||[]).map(f=>f.id);

     // build and insert NEW areas, referencing the NEW floor ids
     let _updateAreaIdx=0;
     const allAreas=uniqueFloors.flatMap(floor=>(committedAreas[floor]||[]).filter(a=>a.area_type).flatMap((a)=>{
       const i=_updateAreaIdx++;
       const mls=(a.mat_lines&&a.mat_lines.length>0)?a.mat_lines:[{material:a.material||"",thickness_in:a.thickness_in||"",r_value:a.r_value||"",oc:a.oc||""}];
       return mls.map((ml,mi)=>{
         const mat=materialMap[ml.material];
         const {qty,unit,unit_price,line_total}=calcAreaForSave(a,ml,mi,mat,variantMap);
         return {project_id:targetProjectId,floor_id:floorMap[floor],area_type:a.area_type,material:ml.material,thickness_in:ml.thickness_in||null,r_value:ml.r_value,sqft:a.sqft,qty,unit,unit_price,line_total,order_index:i*10+mi,company_id:companyId,options:mi===0?(a.options||[]):[],paint_sqft:mi===0?Number(a.paint_sqft||0):0,deduct_sqft:mi===0?Number(a.deduct_sqft||0):0,price_override:mi===0?(a.price_override||null):null,phase:mi===0?(a.phase||null):null,is_optional:mi===0?(a.is_optional||false):false,optional_note:mi===0?(a.optional_note||""):"",note:mi===0?(a.note||""):""};
       });
     }));

     if(allAreas.length>0){
       const {data:areaRows, error:areaInsErr}=await supabase.from("areas").insert(allAreas).select();
       if(areaInsErr){
         // roll back the new floors we just inserted — old data still untouched
         await supabase.from("floors").delete().in("id", newFloorIds);
         throw areaInsErr;
       }
       const orderToId={};
       (areaRows||[]).forEach(r=>{ orderToId[r.order_index]=r.id; });
       const segs=[];let _si=0;
       uniqueFloors.forEach(floor=>{
         (committedAreas[floor]||[]).filter(a=>a.area_type).forEach(a=>{
           const primaryId=orderToId[_si*10];_si++;
           if(!primaryId)return;
           (a.measurements||[]).forEach(m=>segs.push({area_id:primaryId,height:m.h,length:m.l,qty:m.q||1,sqft:m.sqft,source:"field",company_id:companyId}));
         });
       });
       if(segs.length>0){
         const {error:segInsErr} = await supabase.from("segments").insert(segs);
         if(segInsErr){
           // roll back the new areas + floors — old data still untouched
           await supabase.from("areas").delete().in("id", (areaRows||[]).map(r=>r.id));
           await supabase.from("floors").delete().in("id", newFloorIds);
           throw segInsErr;
         }
       }
     }

     // Everything new is confirmed safely in place - only now is it safe
     // to remove the old rows.
     if(oldAreaIds.length){
       const { error:segDelErr } = await supabase.from("segments").delete().in("area_id", oldAreaIds);
       if(segDelErr) throw segDelErr;
       const { error:areaDelErr } = await supabase.from("areas").delete().in("id", oldAreaIds);
       if(areaDelErr) throw areaDelErr;
     }
     if(oldFloorIds.length){
       const { error:floorDelErr } = await supabase.from("floors").delete().in("id", oldFloorIds);
       if(floorDelErr) throw floorDelErr;
     }

     // Only now, with the new data confirmed in and the old data cleaned
     // up, update the project's own fields - including the measurement
     // snapshot, which should only ever reflect data we've actually
     // confirmed made it into areas/floors, never an attempt that failed.
     const nowIso = new Date().toISOString();
     const updateFields = {
        name:projectName||"New Project",
        address:projectAddress||"",
        lead_id:Number(effectiveLeadId)||null,
        crew_notes:JSON.stringify(crewNotes),
        measurement_snapshot: buildMeasurementSnapshot(),
        updated_at: nowIso,
      };
     if(allComplete && (currentProj?.pipeline_status||"Draft")==="Draft"){
        updateFields.pipeline_status = "Measured";
      }
      const {data:updData, error:updErr} = await supabase.from("projects").update(updateFields).eq("id", targetProjectId).select("updated_at").maybeSingle();
      if(updErr) throw updErr;
      // Use whatever the database actually recorded, not our own guessed
      // timestamp - if a database trigger stamps its own updated_at value
      // (a common pattern), our guess would never quite match it, causing
      // this session's OWN next save to be falsely flagged as a conflict
      // with itself.
      setLoadedUpdatedAt(updData?.updated_at || nowIso);
      logEvent("✅ Save completed successfully (existing project updated)");

    wasSaved.current = true;
    if(!silent){ setSaved(true); setSavedProjectId(targetProjectId); }
    else { setSavedProjectId(targetProjectId); }
    clearDraft(); setHasUnsavedChanges(false);
      return;
    }

    // ── NEW PROJECT: insert ──
      const allComplete = floors.every(f=>(areas[f]||[]).every(a=>!a.area_type||isAreaComplete(a)));
      const {data:proj,error:pe} = await supabase.from("projects").insert([{
        lead_id:Number(effectiveLeadId), name:projectName||"New Project", address:projectAddress||"",
        status:"Active", source:"field", company_id:companyId,
        crew_notes: JSON.stringify(crewNotes),
        measurement_snapshot: buildMeasurementSnapshot(),
        pipeline_status: allComplete ? "Measured" : "Draft",
      }]).select().single();
      if(pe)throw pe;
      const uniqueNewFloors=[...new Set(floors)];
      const {data:floorRows}=await supabase.from("floors").insert(uniqueNewFloors.map((name,i)=>({project_id:proj.id,name,order_index:i+1,company_id:companyId}))).select();
      const floorMap={};(floorRows||[]).forEach(f=>{floorMap[f.name]=f.id;});
      let _newAreaIdx=0;
      const allAreas=uniqueNewFloors.flatMap(floor=>(committedAreas[floor]||[]).filter(a=>a.area_type).flatMap((a)=>{
        const i=_newAreaIdx++;
        const mls=(a.mat_lines&&a.mat_lines.length>0)?a.mat_lines:[{material:a.material||"",thickness_in:a.thickness_in||"",r_value:a.r_value||"",oc:a.oc||""}];
        return mls.map((ml,mi)=>{const mat=materialMap[ml.material];const {qty,unit,unit_price,line_total}=calcAreaForSave(a,ml,mi,mat,variantMap);return {project_id:proj.id,floor_id:floorMap[floor],area_type:a.area_type,material:ml.material,thickness_in:ml.thickness_in||null,r_value:ml.r_value,sqft:a.sqft,qty,unit,unit_price,line_total,order_index:i*10+mi,company_id:companyId,options:mi===0?(a.options||[]):[],paint_sqft:mi===0?Number(a.paint_sqft||0):0,deduct_sqft:mi===0?Number(a.deduct_sqft||0):0,price_override:mi===0?(a.price_override||null):null,phase:mi===0?(a.phase||null):null,is_optional:mi===0?(a.is_optional||false):false,optional_note:mi===0?(a.optional_note||""):"",note:mi===0?(a.note||""):""}; });
      }));
      if(allAreas.length>0){
        const {data:areaRows,error:ae}=await supabase.from("areas").insert(allAreas).select();
        if(ae)throw ae;
        const orderToId2={};
        (areaRows||[]).forEach(r=>{ orderToId2[r.order_index]=r.id; });
        const segs=[];let _si2=0;
        uniqueNewFloors.forEach(floor=>{(committedAreas[floor]||[]).filter(a=>a.area_type).forEach(a=>{const primaryId=orderToId2[_si2*10];_si2++;if(!primaryId)return;(a.measurements||[]).forEach(m=>segs.push({area_id:primaryId,height:m.h,length:m.l,qty:m.q||1,sqft:m.sqft,source:"field",company_id:companyId}));});});
        if(segs.length>0)await supabase.from("segments").insert(segs);
      }
      const allAreasList=floors.flatMap(floor=>(committedAreas[floor]||[]).filter(a=>a.area_type).flatMap(a=>{const mls=(a.mat_lines&&a.mat_lines.length>0)?a.mat_lines:[{material:a.material||"",thickness_in:a.thickness_in||""}];return mls.map(ml=>({...a,material:ml.material,thickness_in:ml.thickness_in}));}));
      const finalLaborCost=laborRoles.reduce((s,r)=>s+Number(r.hours||0)*Number(r.days||1)*Number(r.people||1)*Number(r.rate||0),0);
      // actual conditioned sqft for the job — NOT the dollar total, which was
      // previously passed here by mistake and threw off consumables scaling
      const realTotalSqft=floors.reduce((s,f)=>s+(areas[f]||[]).filter(a=>!a.is_optional).reduce((ss,a)=>ss+(a.sqft||0),0),0);
      const pricing=await calculateJobPrice(companyId,allAreasList,realTotalSqft);
      const fuelCostCalc=Number(jobMiles||0)*2*fuelRate;
      const {data:assetList}=await supabase.from("assets").select("*").eq("company_id",companyId);
      const depreciationCost=((assetList||[]).reduce((s,a)=>(s+(Number(a.purchase_price||0)-Number(a.salvage_value||0))/Number(a.useful_life_years||5)/12),0))/20;
      const repData=selectedRep?salesReps.find(r=>r.id===selectedRep):null;
      const commissionPct=repData?Number(repData.commission_pct||0):0;
      const totalCostWithLabor=pricing.material_cost+pricing.overhead_cost+finalLaborCost+fuelCostCalc+depreciationCost;
      const basePriceWithMargin=totalCostWithLabor*(1+(pricing.profit_margin_pct||30)/100);
      const commissionCost=basePriceWithMargin*commissionPct/100;
      const finalPriceWithLabor=basePriceWithMargin+commissionCost;
      await supabase.from("customers").update({estimate_amount:Math.round(finalPriceWithLabor*100)/100}).eq("id",effectiveLeadId);
      const allOptions=floors.flatMap(floor=>(areas[floor]||[]).filter(a=>a.area_type&&a.sqft&&(a.options||[]).length>0).map(a=>({area_type:a.area_type,floor,sqft:a.sqft,options:a.options,mat_lines:a.mat_lines})));
      await supabase.from("quotes").insert([{project_id:proj.id,subtotal:pricing.material_cost,tax_rate:0,tax_total:0,grand_total:Math.round(finalPriceWithLabor*100)/100,final_price:Math.round(finalPriceWithLabor*100)/100,material_cost:pricing.material_cost,overhead_cost:pricing.overhead_cost,labor_cost:Math.round(finalLaborCost*100)/100,labor_hours:laborRoles.reduce((s,r)=>s+Number(r.hours||0)*Number(r.days||1)*Number(r.people||1),0),crew_size:laborRoles.filter(r=>Number(r.hours||0)>0).length,labor_rate:laborRoles.find(r=>Number(r.hours||0)>0)?.rate||45,profit_margin_pct:pricing.profit_margin_pct,fuel_cost:Math.round(fuelCostCalc*100)/100,commission_cost:Math.round(commissionCost*100)/100,commission_pct:commissionPct,job_miles:Number(jobMiles||0),sales_rep_id:selectedRep||null,notes:allOptions.length>0?JSON.stringify(allOptions):null,status:"Draft",company_id:companyId}]);
      wasSaved.current = true;
      if(!silent){ setSaved(true); } setSavedProjectId(proj.id); setLoadedUpdatedAt(proj.updated_at||new Date().toISOString()); logEvent(`✅ New project created successfully (id: ${proj.id})`); clearDraft();
      setHasUnsavedChanges(false);
      // The address bar still says /project/new. If the phone reloads this page
      // (or you come back to it), that would open a blank NEW estimate and the
      // next save would create a second project for the same customer. Point
      // the address bar at the saved project instead, so coming back reopens it.
      try{ localStorage.setItem("cub_last_saved_project", JSON.stringify({id:proj.id, lead_id:effectiveLeadId, name:projectName||"", address:projectAddress||"", at:Date.now()})); }catch(e){}

      // If started from "By Drawings", import the drawing draft into the new estimate
      if(fromDrawing){
        try{
          const draft=JSON.parse(localStorage.getItem("drawing_draft")||"[]");
          if(draft.length>0){
            const {data:floorRows}=await supabase.from("floors").select("id,name").eq("project_id",proj.id);
            const fmap={}; (floorRows||[]).forEach(f=>fmap[f.name]=f.id);
            const {data:{user:u}}=await supabase.auth.getUser();
            const {data:cd2}=await getMyCompany(u.id);
            const inserts=draft.map((a,i)=>({
              project_id:proj.id, floor_id:fmap[a.floor]||floorRows?.[0]?.id,
              company_id:cd2?.id, area_type:a.areaType, sqft:a.sqft,
              order_index:i*10, material:null, r_value:null, thickness_in:null,
              options:[], paint_sqft:0, deduct_sqft:0,
            })).filter(a=>a.floor_id);
            if(inserts.length) await supabase.from("areas").insert(inserts);
            localStorage.removeItem("drawing_draft");
            // Reload so the imported areas appear as cards
            window.location.href=`/project/${proj.id}`;
            return;
          }
        }catch(e){ console.warn("Drawing draft import error:",e.message); }
      }
      // Tell the ROUTER (not just the address bar) that this is now the saved
      // project. Editing the address bar by hand left the app's own navigation
      // state still on "/project/new", so leaving and coming back could reopen
      // a blank new estimate for the same customer. This swaps the history
      // entry in place, so Back / return always lands on the saved project.
      navigate(`/project/${proj.id}`,{replace:true});
    }catch(err){console.error(err);logEvent(`❌ SAVE FAILED: ${err.message||JSON.stringify(err)}`);setHasUnsavedChanges(true);if(!silent)alert("Error: "+(err.message||JSON.stringify(err)));}
    finally{if(!silent)setSaving(false);}
  }

  async function pushToBoardPlaster(){
    if(!selectedLeadId) return;
    // Real synchronous lock (unlike React state, which only disables the
    // button after a re-render) - this function does a SELECT to check for
    // an existing Board & Plaster estimate, then either updates it or
    // inserts a new one. A fast double-tap could let two overlapping calls
    // both see "nothing exists yet" and both insert, creating two separate
    // estimates for the same customer. Same race class, same fix, as the
    // HERS push-to-Insulation/push-to-Board-Plaster lock.
    if(pushBPLockRef.current) return;
    pushBPLockRef.current = true;
    // Push every area type, not just a pre-filtered "relevant" subset - let
    // the user delete whatever doesn't apply to plaster on the other side
    // (e.g. Rim Joist is sometimes needed, sometimes not).
    // Each in-memory area is already one physical wall/ceiling (combo
    // materials live as mat_lines INSIDE one area object, not as separate
    // area objects) - so no dedup is needed here, unlike importing from the
    // database where each combo material line becomes its own row. Carry
    // the real H×L measurements array straight across instead of just the
    // flat total, so the breakdown shows up on the Board & Plaster side
    // too, not just one opaque number.
    const pushAreas = floors.flatMap(floor=>(areas[floor]||[])
      .filter(a=>a.area_type && a.sqft>0)
      .map(a=>({
        id:Date.now()+Math.random(), source:"insulation", floor, area_type:a.area_type, sqft:a.sqft,
        thickness:'1/2"', thicknessOther:"", layers:1,
        measurements:(a.measurements||[]).map(m=>({h:m.h,l:m.l,q:m.q||1,sqft:m.sqft})),
        mh:"", ml:"", mq:"1", deduct:a.deduct_sqft||"", note:"",
        finish:"Smooth skim coat",
      })));

    const backId = projectId || savedProjectId;
    if(!backId){ alert("Tap Save first, so you can come back to this estimate from Board & Plaster."); pushBPLockRef.current=false; return; }
    if(!pushAreas.length){ alert("No wall/ceiling/fire-blocking areas to push."); pushBPLockRef.current=false; return; }
    if(!window.confirm(`Push ${pushAreas.length} area(s) to Board & Plaster?\n\nAreas you added directly in Board & Plaster are kept. Areas from an earlier push are refreshed with these. If none exists yet, a new Board & Plaster estimate is created.`)){ pushBPLockRef.current=false; return; }
    try {
      // Pushing requires a real connection anyway, so if this customer was
      // created offline and hasn't synced yet, resolve it to a real id
      // now rather than pushing a Board & Plaster estimate linked to a
      // customer id that doesn't exist on the server.
      let effectiveLeadId = selectedLeadId;
      if(isPendingLeadId(effectiveLeadId)) effectiveLeadId = await resolvePendingCustomerIfNeeded(effectiveLeadId);
      const {data:{user}} = await supabase.auth.getUser();
      const {data:cd} = await getMyCompany(user.id);
      const companyIdForPush = cd?.id||null;
      if(!companyIdForPush) throw new Error("Could not find your company. Check your connection and try again.");

      const { data:existing } = await supabase.from("board_plaster_estimates")
        .select("id,address,areas,status").eq("customer_id",Number(effectiveLeadId)).order("created_at",{ascending:false}).limit(5);
      // Only reuse a Board & Plaster estimate that is still open (Draft or
      // Sent). One that was Accepted or Declined belongs to a finished job, so
      // a new insulation estimate for the same customer and address starts a
      // fresh Board & Plaster estimate instead of being added to the old one.
      const openOnes = (existing||[]).filter(e=>isOpenBPStatus(e.status));
      let target = pickBPTarget(openOnes, projectAddress);
      let addedToExisting = !!target;

      if(target){
        const { error } = await supabase.from("board_plaster_estimates")
          .update({ areas: mergeBPAreas(target.areas, pushAreas, "insulation"), address: target.address||projectAddress, updated_at:new Date().toISOString() })
          .eq("id", target.id);
        if(error) throw error;
      } else {
        const { data:created, error } = await supabase.from("board_plaster_estimates").insert([{
          company_id: companyIdForPush, customer_id: Number(effectiveLeadId),
          address: projectAddress||"", status:"Draft", areas: pushAreas, line_items:[], payment_schedule:[],
        }]).select().single();
        if(error) throw error;
        target = created;
      }
      alert(addedToExisting
        ? `✅ Added to the existing Board & Plaster estimate (${target.address||"no address"}).`
        : `✅ Created a new Board & Plaster estimate (${projectAddress||"no address"}).`);
      navigate(`/board-plaster/${target.id}?from=${backId}`);
    } catch(err){
      alert("Error pushing: "+(err.message||JSON.stringify(err)));
    } finally {
      pushBPLockRef.current = false;
    }
  }

  useEffect(()=>{if(saved){const t=setTimeout(()=>setSaved(false),3000);return()=>clearTimeout(t);}},[saved]);

  const currentAreas=areas[activeFloor]||[];
  const panelProps={floors,areas,materialMap,variantMap,crewNotes,projectName,projectAddress,customer:selectedLead};

  if(loadingProject) return <div style={{minHeight:"100vh",display:"flex",alignItems:"center",justifyContent:"center",fontFamily:"system-ui",color:"#64748b"}}>Loading estimate…</div>;

  return (
    <div style={{fontFamily:"system-ui,sans-serif",color:C.ink,background:C.bg,minHeight:"100%",display:"flex",flexDirection:"column",WebkitOverflowScrolling:"touch"}}>
      {saved&&(
        // No max-width/wrap before meant this banner (4 buttons + label,
        // centered) could run past both edges of a narrow phone screen with
        // no way to reach whatever got pushed off - same class of issue as
        // the sticky header's button row below. Now it wraps instead.
        <div style={{position:"fixed",top:12,left:"50%",transform:"translateX(-50%)",zIndex:300,display:"flex",flexWrap:"wrap",alignItems:"center",justifyContent:"center",gap:10,maxWidth:"94vw",background:"#059669",color:"#fff",padding:"8px 16px",borderRadius:20,fontSize:12,fontWeight:700,boxShadow:"0 4px 16px rgba(0,0,0,.15)"}}>
          <span>✅ Saved!</span>
          {savedProjectId&&(<><button onClick={()=>navigate(`/project/drawings/${savedProjectId}`)} style={{background:"#7c3aed",color:"white",border:"none",borderRadius:12,padding:"3px 10px",fontSize:11,fontWeight:700,cursor:"pointer"}}>📐 Drawings</button><button onClick={()=>navigate(`/field-report/${savedProjectId}`)} style={{background:"#3b82f6",color:"white",border:"none",borderRadius:12,padding:"3px 10px",fontSize:11,fontWeight:700,cursor:"pointer"}}>📋 Office</button><button onClick={()=>navigate(`/quote/${savedProjectId}`)} style={{background:"white",color:"#059669",border:"none",borderRadius:12,padding:"3px 10px",fontSize:11,fontWeight:700,cursor:"pointer"}}>📄 Quote</button>{offersBoardPlaster && <button onClick={pushToBoardPlaster} style={{background:"white",color:"#b45309",border:"none",borderRadius:12,padding:"3px 10px",fontSize:11,fontWeight:700,cursor:"pointer"}}>🧱 B&amp;P</button>}</>)}
        </div>
      )}
      {isLocked && (
        <div style={{background:"#fef3c7",borderBottom:"2px solid #f59e0b",padding:"8px 16px",display:"flex",alignItems:"center",justifyContent:"space-between",gap:12}}>
          <span style={{fontSize:13,fontWeight:700,color:"#92400e"}}>🔒 This estimate has been sent to the customer — it is read-only.</span>
          <button onClick={()=>navigate(-1)} style={{fontSize:12,fontWeight:700,padding:"4px 14px",borderRadius:6,border:"1px solid #f59e0b",background:"#fff",color:"#92400e",cursor:"pointer"}}>← Go Back</button>
        </div>
      )}
      <div style={{position:"sticky",top:0,zIndex:100,background:C.white,borderBottom:`1px solid ${C.border}`,padding:"8px 12px",display:"flex",flexWrap:"wrap",justifyContent:"space-between",alignItems:"center",flexShrink:0,gap:8}}>
        <button onClick={()=>navigate(-1)} title="Back"
          style={{border:"1px solid #cbd5e1",background:"#fff",color:"#64748b",cursor:"pointer",
            fontSize:12,fontWeight:700,padding:"5px 10px",borderRadius:8,flexShrink:0}}>
          ← Back
        </button>
        <span style={{fontWeight:700,fontSize:14,flex:1,overflow:"hidden",whiteSpace:"nowrap",textOverflow:"ellipsis",minWidth:100}}>{isEditing?(isLocked?"🔒 View Estimate":"✏️ Edit Estimate"):(projectName||"New Project")}</span>
        {/* Was overflowX:"auto" - on a narrow phone the last button(s) (e.g.
            "To Board & Plaster") sat past the edge of the screen with only a
            horizontal swipe to reach them, which isn't obvious and can end
            up effectively unclickable. Wrapping instead means every button
            is always fully visible and tappable, just possibly on a second
            line - nothing is ever hidden off-screen. */}
        <div style={{display:"flex",gap:6,flexWrap:"wrap",maxWidth:"100%",justifyContent:"flex-end"}}>
          <DebugLogButton />
          {savedProjectId&&(<><button onClick={()=>navigate(`/project/drawings/${savedProjectId}`)} style={{...BtnD,background:"#7c3aed",height:32,fontSize:12,padding:"0 10px",borderRadius:8,flexShrink:0}}>📐 Drawings</button><button onClick={()=>navigate(`/field-report/${savedProjectId}`)} style={{...BtnD,background:"#3b82f6",height:32,fontSize:12,padding:"0 10px",borderRadius:8,flexShrink:0}}>📋 Office</button><button onClick={()=>navigate(`/quote-pricing/${savedProjectId}`)} style={{...BtnD,background:"#f97316",height:32,fontSize:12,padding:"0 10px",borderRadius:8,flexShrink:0}}>📄 Quote</button>{offersBoardPlaster && <button onClick={pushToBoardPlaster} style={{...BtnD,background:"#b45309",height:32,fontSize:12,padding:"0 10px",borderRadius:8,flexShrink:0}}>🧱 B&amp;P</button>}</>)}
          {!isLocked && <button onClick={saveProject} disabled={saving} style={{...BtnD,fontSize:13,height:32,padding:"0 14px",background:saving?"#64748b":C.ink,borderRadius:8,opacity:!selectedLeadId?0.4:1,flexShrink:0}}>{saving?"…":"Save"}</button>}
        </div>
      </div>

      <div style={{display:"flex",flex:1,overflow:"hidden"}}>
        <div ref={areaListRef} style={{flex:1,overflowY:"auto",overflowX:"hidden",padding:"8px 12px 200px 12px",minWidth:0,boxSizing:"border-box",width:"100%"}}>
          <CustomerSection leads={leads} selectedLead={selectedLead} selectedLeadId={selectedLeadId}
            projectAddress={projectAddress} projectName={projectName}
            onSelect={(lead)=>{setSelectedLeadId(String(lead.id));setProjectName(lead.name||"");/* never overwrite address when editing */}}
            onClear={()=>{setSelectedLeadId("");setProjectName("");if(!projectId) setProjectAddress("");}}
            isEditing={isEditing} isLocked={isLocked}
            onSaveNew={saveNewCustomer} onUpdateCustomer={updateCustomer} onAddressChange={isLocked ? ()=>{} : setProjectAddress} onNameChange={setProjectName} />

            <div style={CARD_ORANGE} className={currentAreas.some(a=>!isAreaComplete(a))?"area-focus-bg":""}>
            <div style={{display:"flex",gap:6,marginBottom:6}}>
              <select style={{...S,flex:1,height:32,fontSize:12}} value={crewNotes.const_type} onChange={e=>setCrewNotes(p=>({...p,const_type:e.target.value}))}><option value="">Job type…</option>{(dbConstTypes.length?dbConstTypes:CONST_TYPES).map(t=><option key={t}>{t}</option>)}</select>
              <select style={{...S,flex:1,height:32,fontSize:12}} value={crewNotes.ladder} onChange={e=>setCrewNotes(p=>({...p,ladder:e.target.value}))}><option value="">Ladder…</option>{(dbLadderOpts.length?dbLadderOpts:LADDER_OPTS).map(l=><option key={l}>{l}</option>)}</select>
            </div>
            <div style={{display:"flex",gap:6,alignItems:"center",marginBottom:6}}>
              <span style={{fontSize:11,color:C.muted,whiteSpace:"nowrap"}}>FireBlock</span>
              {["Yes","No"].map(v=>(<button key={v} onClick={()=>setCrewNotes(p=>({...p,fire_blocking:v}))} style={{...Btn,height:30,fontSize:12,padding:"0 10px",background:crewNotes.fire_blocking===v?C.ink:C.white,color:crewNotes.fire_blocking===v?"#fff":C.muted,borderColor:crewNotes.fire_blocking===v?C.ink:C.border}}>{v}</button>))}
              <span style={{fontSize:11,color:C.muted,whiteSpace:"nowrap",marginLeft:4}}>Park</span>
              {["Yes","No"].map(v=>(<button key={v} onClick={()=>setCrewNotes(p=>({...p,parking:v}))} style={{...Btn,height:30,fontSize:12,padding:"0 10px",background:crewNotes.parking===v?C.ink:C.white,color:crewNotes.parking===v?"#fff":C.muted,borderColor:crewNotes.parking===v?C.ink:C.border}}>{v}</button>))}
              <input placeholder="Units" value={crewNotes.units} onChange={e=>setCrewNotes(p=>({...p,units:e.target.value}))} style={{...I,flex:1,height:30,fontSize:12}} />
            </div>
            <AutoGrowText placeholder="Other info for crew…" value={crewNotes.extra_notes||""} onChange={v=>setCrewNotes(p=>({...p,extra_notes:v}))} style={{...I,width:"100%",fontSize:12}} />
          </div>

          <div style={{display:"flex",flexWrap:"wrap",gap:4,marginBottom:5}} className={currentAreas.some(a=>!isAreaComplete(a))?"area-focus-bg":""}>
            {floors.map(floor=>{
              const act=activeFloor===floor;
              // Any area with a type set counts as "content on this floor" -
              // not just fully-measured ones. Otherwise a freshly copied
              // area (material set, measurements still blank) wouldn't turn
              // the floor tab green until you'd already gone and measured it,
              // which defeats the point of seeing at a glance where you still
              // need to fill something in.
              const hasAreas=(areas[floor]||[]).some(a=>a.area_type);
              return (
                <div key={floor} className="floor-btn" style={{display:"inline-flex",alignItems:"center",borderRadius:8,border:act?"2px solid #059669":"2px solid #86efac",background:act?"#059669":(hasAreas?"#dcfce7":C.white),boxShadow:act?"0 2px 8px rgba(5,150,105,.3)":"none",overflow:"hidden"}}>
                  <button onClick={()=>{setActiveFloor(floor); saveUIState({activeFloor:floor});}} style={{border:"none",background:"none",padding:hasAreas?"8px 14px":"8px 6px 8px 14px",cursor:"pointer",fontSize:14,fontWeight:700,whiteSpace:"nowrap",color:act?"#fff":"#059669"}}>{floor}{hasAreas&&!act&&<span style={{marginLeft:4,fontSize:10}}>✓</span>}</button>
                  {!hasAreas && (
                    <button onClick={()=>deleteFloor(floor)} title={`Delete ${floor} floor`}
                      style={{border:"none",background:"none",cursor:"pointer",padding:"8px 10px 8px 4px",fontSize:12,color:act?"rgba(255,255,255,0.75)":"#94a3b8",lineHeight:1}}>
                      ✕
                    </button>
                  )}
                </div>
              );
            })}
            {addingFloor?(
              <div style={{display:"flex",gap:3}}>
                <input autoFocus placeholder="Name" value={newFloorName} onChange={e=>setNewFloorName(e.target.value)} onKeyDown={e=>{if(e.key==="Enter")addFloor();if(e.key==="Escape")setAddingFloor(false);}} style={{...I,width:75}} />
                <button onClick={addFloor} style={{...BtnD,padding:"0 6px"}}>✓</button>
                <button onClick={()=>setAddingFloor(false)} style={{...Btn,padding:"0 5px"}}>✕</button>
              </div>
            ):(
              <button onClick={()=>setAddingFloor(true)} className="floor-btn" style={{padding:"8px 14px",borderRadius:8,height:"auto",border:"2px dashed #86efac",background:"none",color:"#059669",cursor:"pointer",fontSize:14,fontWeight:700,whiteSpace:"nowrap"}}>+ Floor</button>
            )}
          </div>

          <div style={{display:"flex",gap:6,marginBottom:6}}>
            <button onClick={()=>addArea(activeFloor)} className={currentAreas.some(a=>!isAreaComplete(a))?"area-focus-bg":""} style={{flex:1,padding:"7px",borderRadius:7,border:`1px dashed ${C.border}`,background:C.white,color:C.muted,cursor:"pointer",fontSize:11,fontWeight:600,height:"auto"}}>+ Add area to {activeFloor}</button>
            <button onClick={()=>setShowVoiceCapture(true)}
              title="Dictate an area by voice"
              style={{border:"none",background:"#2563eb",color:"#fff",borderRadius:7,padding:"0 12px",cursor:"pointer",fontSize:13,fontWeight:700,whiteSpace:"nowrap",flexShrink:0}}>
              🎙️
            </button>
            {savedProjectId&&(
              <button onClick={()=>navigate(`/project/drawings/${savedProjectId}`)}
                title="Measure areas from a PDF floor plan"
                style={{border:"none",background:"#7c3aed",color:"#fff",borderRadius:7,padding:"0 12px",cursor:"pointer",fontSize:11,fontWeight:700,whiteSpace:"nowrap",flexShrink:0}}>
                📐 From Drawing
              </button>
            )}
          </div>

          {/* Focus overlay when an area is being edited */}
         {currentAreas.some(a=>!isAreaComplete(a)) && (
          <style>{`
            @media (max-width: 899px) {
              .area-focus-bg { opacity: 0.3; pointer-events: none; transition: opacity 0.2s; }
            }
          `}</style>
        )}

          {currentAreas.length===0 ? (
            <div style={{textAlign:"center",padding:"14px",color:C.faint,fontSize:11,background:C.white,borderRadius:7,border:`1px solid ${C.border}`,marginBottom:5}}>No areas for {activeFloor} — tap above to add one</div>
          ):(
            <>
              {currentAreas.map((area,idx)=>({area,idx})).filter(({area})=>!isAreaComplete(area)).map(({area,idx})=>(
                <AreaRow key={area.id||area.temp_id} area={area} matTypesLive={matTypesLive} materials={materials} materialMap={materialMap} variantMap={variantMap} onChange={(field,value)=>updateArea(activeFloor,idx,field,value)} onDelete={()=>deleteArea(activeFloor,idx)} onMove={(toFloor)=>{const realI=(areas[activeFloor]||[]).indexOf(area);moveArea(activeFloor,realI>=0?realI:idx,toFloor);}} onCopy={(toFloors)=>{const realI=(areas[activeFloor]||[]).indexOf(area);copyAreaToFloors(activeFloor,realI>=0?realI:idx,toFloors);}} floors={floors} activeFloor={activeFloor} saveOptionsOnly={saveOptionsOnly} onMaterialAdded={loadMaterials} baseAreaTypes={companyAreaTypes.length?companyAreaTypes:AREA_TYPES} onSaveCustomAreaType={saveCustomAreaType} onSaveCustomThickOpt={saveCustomThickOpt} onSaveCustomRVal={saveCustomRVal} dbThickOpts={dbThickOpts} dbRVals={dbRVals} />
              ))}
              {currentAreas.some(a=>isAreaComplete(a))&&(<div style={{fontSize:9,fontWeight:700,color:"#059669",textTransform:"uppercase",letterSpacing:0.5,marginBottom:4,marginTop:2,paddingLeft:2}}>✓ Completed areas</div>)}
              {currentAreas.map((area,idx)=>({area,idx})).filter(({area})=>isAreaComplete(area)).map(({area,idx})=>(
                <AreaRow key={area.id||area.temp_id} area={area} matTypesLive={matTypesLive} materials={materials} materialMap={materialMap} variantMap={variantMap} onChange={(field,value)=>updateArea(activeFloor,idx,field,value)} onDelete={()=>deleteArea(activeFloor,idx)} onMove={(toFloor)=>{const realI=(areas[activeFloor]||[]).indexOf(area);moveArea(activeFloor,realI>=0?realI:idx,toFloor);}} onCopy={(toFloors)=>{const realI=(areas[activeFloor]||[]).indexOf(area);copyAreaToFloors(activeFloor,realI>=0?realI:idx,toFloors);}} floors={floors} activeFloor={activeFloor} saveOptionsOnly={saveOptionsOnly} onMaterialAdded={loadMaterials} baseAreaTypes={companyAreaTypes.length?companyAreaTypes:AREA_TYPES} onSaveCustomAreaType={saveCustomAreaType} onSaveCustomThickOpt={saveCustomThickOpt} onSaveCustomRVal={saveCustomRVal} dbThickOpts={dbThickOpts} dbRVals={dbRVals} />
              ))}
            </>
          )}

          {currentAreas.length>0&&(
            <div style={{display:"flex",justifyContent:"space-between",padding:"4px 8px",background:C.white,borderRadius:6,border:`1px solid ${C.border}`,marginBottom:5,fontSize:11}}>
              <span style={{color:C.muted,fontWeight:600}}>{activeFloor} subtotal</span>
              <span style={{fontWeight:700}}>${fmt(floorTotal(activeFloor))}</span>
            </div>
          )}
        </div>

        <div className="estimate-side-panel" style={{width:220,flexShrink:0,borderLeft:`1px solid ${C.border}`,background:C.white,overflowY:"auto",padding:"10px 10px 20px"}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
            <div style={{fontSize:10,fontWeight:800,color:C.faint,textTransform:"uppercase",letterSpacing:0.5}}>Estimate</div>
            <button onClick={()=>window.print()} title="Save this exactly as it looks right now as a PDF - a backup you can use to re-enter data if anything ever goes wrong"
              style={{border:"none",background:"none",color:C.faint,cursor:"pointer",fontSize:14}}>
              🖨️
            </button>
          </div>
          <EstimatePanel {...panelProps} />
        </div>
      </div>

      <div className="estimate-bottom-panel" style={{position:"fixed",bottom:0,left:0,right:0,zIndex:200,background:C.white,borderTop:`2px solid ${C.border}`,boxShadow:"0 -2px 12px rgba(0,0,0,.08)"}}>
        <div onClick={()=>setPanelOpen(p=>!p)} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"5px 12px",cursor:"pointer",borderBottom:panelOpen?`1px solid ${C.border}`:"none"}}>
          <span style={{fontSize:10,fontWeight:800,color:C.faint,textTransform:"uppercase",letterSpacing:0.5}}>Estimate</span>
          <div style={{display:"flex",alignItems:"center",gap:8}}>
            <button onClick={(e)=>{e.stopPropagation();window.print();}} title="Save as backup PDF"
              style={{border:"none",background:"none",color:C.faint,cursor:"pointer",fontSize:14,padding:0}}>
              🖨️
            </button>
            <span style={{fontSize:9,color:C.faint}}>{panelOpen?"▼":"▲"}</span>
          </div>
        </div>
        {panelOpen&&(<div style={{maxHeight:"45vh",overflowY:"auto",padding:"8px 12px 24px"}}><EstimatePanel {...panelProps} /></div>)}
      </div>

      {/* Single, always-present print target — a backup snapshot of exactly
          what's on screen right now, independent of whether it's been saved
          to the database yet. Hidden on screen, shown only when printing,
          so the two responsive Estimate panels above never duplicate it. */}
      <div className="print-backup-only">
        <div style={{fontSize:16,fontWeight:800,marginBottom:10}}>Field Measurement Backup — {new Date().toLocaleString()}</div>
        <EstimatePanel {...panelProps} />
      </div>

      <style>{`
        .print-backup-only { display: none; }
        @media print {
          body * { visibility: hidden; }
          .print-backup-only, .print-backup-only * { visibility: visible; }
          .print-backup-only {
            display: block !important;
            position: absolute; top: 0; left: 0; width: 100%;
            font-size: 14px;
          }
        }
        @media (min-width: 900px) { .estimate-bottom-panel { display: none !important; } }
        @media (max-width: 899px) { .estimate-side-panel { display: none !important; } }
        @media (min-width: 900px) {
          .area-hl-input { height: 22px !important; font-size: 11px !important; }
          .area-mq-input { height: 22px !important; font-size: 11px !important; width: 30px !important; }
          .area-deduct { height: 22px !important; font-size: 11px !important; width: 52px !important; }
          .area-select { height: 22px !important; font-size: 11px !important; }
        }
        input[type=number]::-webkit-inner-spin-button,
        input[type=number]::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
        @media (max-width: 899px) { input, select, textarea { font-size: 16px !important; } }
      `}</style>
      {showVoiceCapture && (
        <VoiceAreaCapture
          floors={floors}
          areaTypes={companyAreaTypes.length?companyAreaTypes:AREA_TYPES}
          thickOpts={dbThickOpts.length?dbThickOpts:THICK_OPTS}
          materials={materials}
          onClose={()=>setShowVoiceCapture(false)}
          onTransferEntries={transferVoiceEntries}
        />
      )}
      {deleteConfirmInfo && createPortal(
        <div onClick={()=>setDeleteConfirmInfo(null)}
          style={{position:"fixed",inset:0,zIndex:9999,background:"rgba(15,23,42,0.45)",
            display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
          <div onClick={e=>e.stopPropagation()}
            style={{background:"#fff",borderRadius:12,padding:16,width:"100%",maxWidth:300,
              boxShadow:"0 12px 32px rgba(0,0,0,.25)"}}>
            <div style={{fontSize:13,fontWeight:800,color:C.ink,marginBottom:6}}>"{deleteConfirmInfo.area.area_type}" already has {fmt(deleteConfirmInfo.area.sqft||0)} ft² measured and priced.</div>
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

