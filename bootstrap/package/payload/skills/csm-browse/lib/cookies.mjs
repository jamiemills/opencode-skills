const ONETRUST_SELECTORS = [
  "#onetrust-banner-sdk",
  "#onetrust-consent-sdk",
  ".onetrust-pc-dark-filter",
  ".ot-sdk-container",
];

const ACCEPT_TEXTS = [
  "accept all",
  "accept",
  "agree",
  "allow all",
  "allow",
  "ok",
  "yes",
  "i accept",
  "agree & proceed",
  "continue",
];

const WALL_SRC_RE = /cmpv2|sourcepoint|privacy-mgmt|consent|didomi|onetrust|cookielaw|tcf|sp-prod/i;

// "ok", "yes", "allow" and "continue" also confirm dialogs and grant
// permissions, so a button is clicked only inside something that is evidently a
// cookie banner: below <body>, named for cookies or consent, talking about
// cookies, floating above the page (or a dialog), and not a form.
export const CONSENT_CLICK_EXPRESSION = `(function(){
  var texts=${JSON.stringify(ACCEPT_TEXTS)};
  var named=/cookie|consent|gdpr|privacy[-_]?(banner|notice|popup)/i;
  // True when every bit of text in the box belongs to a button or a link.
  function squash(e){return String(e.textContent||'').replace(/\\s/g,'')}
  function controlLength(e){
    var tag=String(e.tagName).toLowerCase();
    if(tag==='button'||tag==='a'||e.getAttribute('role')==='button')return squash(e).length;
    var n=0;
    for(var i=0;i<(e.children||[]).length;i++)n+=controlLength(e.children[i]);
    return n;
  }
  // The three signals must belong to one banner: the overlay holding the
  // button is itself named or has a named element inside it, and its own text
  // mentions cookies. A name on a wrapper further out says nothing about it.
  function isBanner(b){
    var marked=false,banner=false,prose=false;
    for(var e=b.parentElement;e&&e!==document.body&&e!==document.documentElement;e=e.parentElement){
      var tag=String(e.tagName).toLowerCase();
      if(tag==='form')return false;
      if(named.test((e.id||'')+' '+(e.getAttribute('class')||'')))marked=true;
      var position=getComputedStyle(e).position;
      var role=e.getAttribute('role');
      // The innermost box saying anything beyond its buttons and links says
      // what the button is for: if not cookies, it may be its own popup.
      if(!prose&&controlLength(e)!==squash(e).length){
        if(!/cookie/i.test(e.textContent||''))return false;
        prose=true;
      }
      var modal=position==='fixed'||tag==='dialog'||role==='dialog'||role==='alertdialog';
      if(!modal&&position!=='sticky')continue;
      if(/cookie/i.test(e.textContent||'')){if(marked)banner=true}
      // The nearest dialog is about something else.
      else if(modal&&!banner)return false;
    }
    return banner;
  }
  var buttons=document.querySelectorAll('button,[role="button"],a.button');
  for(var i=0;i<buttons.length;i++){
    var b=buttons[i];
    var t=b.textContent.toLowerCase().trim();
    if(texts.indexOf(t)===-1)continue;
    var r=b.getBoundingClientRect();
    if(r.width>0&&r.height>0&&r.top<window.innerHeight&&isBanner(b)){b.click();return 'clicked: '+t.substring(0,30)}
  }
  return 'no match';
})()`;

export async function dismissCookies(client, sessionId) {
  const audit = [];
  // Pattern 1: OneTrust — remove banner/consent elements
  for (const sel of ONETRUST_SELECTORS) {
    try {
      const response = await client.send(
        "Runtime.evaluate",
        {
          expression: `(function(){var e=document.querySelector('${sel}');if(e){e.remove();return'removed'}return'not found'})()`,
          returnByValue: true,
        },
        sessionId,
      );
      audit.push({ label: `remove:${sel}`, result: response?.result?.value ?? null });
    } catch {}
  }

  // Pattern 2: Sourcepoint — hide parent of consent iframe
  try {
    const response = await client.send(
      "Runtime.evaluate",
      {
        expression: `(function(){var e=document.querySelector('iframe[src*="sourcepoint"],iframe[src*="privacy-mgmt"]');if(e){var p=e;while(p&&p!==document.body){p.style.display='none';p=p.parentElement}return'hidden'}return'not found'})()`,
        returnByValue: true,
      },
      sessionId,
    );
    audit.push({ label: "hide:known-consent-iframe", result: response?.result?.value ?? null });
  } catch {}

  // Pattern 3: Generic — click visible accept buttons in a consent banner
  try {
    const { result } = await client.send(
      "Runtime.evaluate",
      { expression: CONSENT_CLICK_EXPRESSION, returnByValue: true },
      sessionId,
    );
    audit.push({ label: "click:consent-button", result: result?.value ?? null });
    if (result && result.value && result.value !== "no match") {
      await new Promise((r) => setTimeout(r, 1000)); // let click settle
    }
  } catch {}

  // Pattern 4: Fixed privacy overlays — remove position:fixed elements mentioning privacy
  try {
    const { result } = await client.send(
      "Runtime.evaluate",
      {
        expression: `(function(){var all=document.querySelectorAll('#onetrust-banner-sdk,#onetrust-consent-sdk,.ot-sdk-container');var n=0;for(var i=0;i<all.length;i++){var e=all[i],s=getComputedStyle(e);if((s.position==='fixed'||s.position==='sticky')&&e.offsetHeight>0){e.remove();n++}}return'removed='+n})()`,
        returnByValue: true,
      },
      sessionId,
    );
    audit.push({ label: "remove:known-consent-overlay", result: result?.value ?? null });
  } catch {}

  // Pattern 5: full-viewport consent-wall iframes (Sourcepoint cmpv2 and similar)
  try {
    const { result: found } = await client.send(
      "Runtime.evaluate",
      {
        expression: `(function(){
        var re=new RegExp(${JSON.stringify(WALL_SRC_RE.source)},'i');
        var out=[];
        var ifs=document.querySelectorAll('iframe');
        for(var i=0;i<ifs.length;i++){
          var f=ifs[i];
          var s=(f.src||'');
          var r=f.getBoundingClientRect();
          if(r.width>=window.innerWidth*0.9&&r.height>=window.innerHeight*0.9&&re.test(s)){out.push(s)}
        }
        return out;
      })()`,
        returnByValue: true,
      },
      sessionId,
    );
    const walls = (found && found.value) || [];
    if (walls.length === 0) return audit;
  } catch {
    return audit;
  }

  // Pattern 6: try clicking an accept button inside the wall's own execution context
  let clicked = false;
  const contexts = new Map();
  const onCtx = (p) => {
    const c = p.context;
    if (c && c.auxData && c.auxData.frameId) contexts.set(c.auxData.frameId, c.id);
  };
  client.on("Runtime.executionContextCreated", onCtx);
  // F-065: the off() must run even when any intermediate CDP call rejects,
  // or the listener leaks on the daemon's long-lived client.
  try {
    try {
      try {
        await client.send("Runtime.enable", {}, sessionId);
      } catch {}
      try {
        await client.send("Page.enable", {}, sessionId);
      } catch {}
      await new Promise((r) => setTimeout(r, 300));

      const { frameTree } = await client.send("Page.getFrameTree", {}, sessionId);
      const frames = [];
      const walk = (n) => {
        frames.push(n.frame);
        (n.childFrames || []).forEach(walk);
      };
      walk(frameTree);
      const wallFrame = frames.find((f) => WALL_SRC_RE.test(f.url));
      const ctxId = wallFrame && contexts.get(wallFrame.id);
      if (ctxId) {
        const { result } = await client.send(
          "Runtime.evaluate",
          {
            expression: `(function(){
            var texts=[${ACCEPT_TEXTS.map((t) => `"${t}"`).join(",")}];
            var all=document.querySelectorAll('button,a,[role="button"]');
            for(var i=0;i<all.length;i++){
              var b=all[i];
              var t=(b.textContent||'').toLowerCase().trim();
              var r=b.getBoundingClientRect();
              if (r.width > 0 && r.height > 0 && texts.some(function(x){return t===x})) {
                b.click(); return 'clicked';
              }
            }
            return 'no match';
          })()`,
            returnByValue: true,
            contextId: ctxId,
          },
          sessionId,
        );
        clicked = !!(result && result.value === "clicked");
        audit.push({ label: "click:consent-wall", result: result?.value ?? null });
      }
    } finally {
      client.off("Runtime.executionContextCreated", onCtx);
    }
  } catch {}
  if (clicked) {
    await new Promise((r) => setTimeout(r, 1000));
  }

  // Pattern 7: fallback — remove any remaining full-viewport wall iframes and unlock scroll
  try {
    const { result } = await client.send(
      "Runtime.evaluate",
      {
        expression: `(function(){
        var re=new RegExp(${JSON.stringify(WALL_SRC_RE.source)},'i');
        var n=0;
        var ifs=document.querySelectorAll('iframe');
        for(var i=0;i<ifs.length;i++){
          var f=ifs[i];
          var s=(f.src||'');
          var r=f.getBoundingClientRect();
          if(r.width>=window.innerWidth*0.9&&r.height>=window.innerHeight*0.9&&re.test(s)){
            f.remove(); n++;
          }
        }
        if(n>0){
          document.body.style.overflow='visible';
          document.documentElement.style.overflow='auto';
          document.body.style.position='static';
          document.documentElement.style.position='static';
        }
        return 'removed='+n;
      })()`,
        returnByValue: true,
      },
      sessionId,
    );
    audit.push({ label: "remove:consent-wall", result: result?.value ?? null });
  } catch {}
  return audit;
}
