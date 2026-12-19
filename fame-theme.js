/* FAME website theme preference */
(function(){
  const key="fame_website_theme";
  const valid=["automatic","light","dark"];
  let saved="automatic";
  try{const value=localStorage.getItem(key);if(valid.includes(value))saved=value;}catch(e){}
  function apply(theme){
    if(!valid.includes(theme))theme="automatic";
    document.documentElement.setAttribute("data-fame-theme",theme);
    if(document.body)document.body.setAttribute("data-fame-theme",theme);
    const control=document.getElementById("fameThemeSelect");
    if(control&&control.value!==theme)control.value=theme;
    const meta=document.querySelector('meta[name="theme-color"]');
    if(meta)meta.setAttribute("content",theme==="light"?"#F7F5FA":theme==="dark"?"#080808":"#54208B");
  }
  function mount(){
    apply(saved);
    if(document.getElementById("fameThemeControl"))return;
    const wrap=document.createElement("div");
    wrap.id="fameThemeControl";
    wrap.innerHTML='<label for="fameThemeSelect">Appearance</label><select id="fameThemeSelect" aria-label="Choose FAME appearance"><option value="automatic">Automatic</option><option value="light">Light</option><option value="dark">Dark</option></select>';
    document.body.appendChild(wrap);
    const select=wrap.querySelector("select");
    select.value=saved;
    select.addEventListener("change",function(){
      saved=this.value;
      try{localStorage.setItem(key,saved);}catch(e){}
      apply(saved);
    });
  }
  apply(saved);
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",mount,{once:true});else mount();
})();