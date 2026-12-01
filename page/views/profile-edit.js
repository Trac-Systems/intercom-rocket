// Edit profile (X style): banner, picture, name, bio, links, handle, topics. A picked image opens a crop step
// (drag, zoom); Apply encodes it in this tab under the node's limits; Save sends one signed `profile set`.
import { html, useApp, useState, useEffect, useRef, Modal, Avatar, Icon, toast, invalidate, errText } from '../lib/ui.js';
import { AVATAR, encodeCrop, clampCenter, drawCrop, readImage, base64Of, kb } from '../lib/image.js';
import { loadBannerSpec, bannerPatch } from '../lib/banner.js';

const HANDLE = /^[a-z0-9_]{2,24}$/;
const TOPIC = /^[\p{L}\p{N}_-]{1,40}$/u;
// The node says "does not fit" when the rest of the card leaves less room than 6 KB: try smaller encodings.
const AVATAR_RETRY = [2048, 1536, 1152, 864];
// Used until the node reports its room: a 4 KB card leaves about 2.4 KB for the picture.
const AVATAR_ROOM_GUESS = 2400;

const fieldsOf = (p) => ({ name: p.untrustedName || '', handle: p.handle || '', bio: p.untrustedBio || '',
  links: (p.untrustedLinks || []).join('\n'), topics: (p.topics || []).join(', ') });

/** The editor as a dialog (profile page) or inline (Settings → Profile). */
export function EditProfileModal({ onClose }) {
  const [crop, setCrop] = useState(null);
  const ed = useEditor(onClose);
  if (crop) {
    return html`<${Modal} title="Edit media" cls="pe-modal" icon="back" onClose=${() => setCrop(null)}
      action=${html`<button class="btn light sm" onClick=${() => crop.apply()}>Apply</button>`}>
      <${Cropper} job=${crop} onDone=${(r) => { ed.take(crop.kind, r); setCrop(null); }}/>
    <//>`;
  }
  return html`<${Modal} title="Edit profile" cls="pe-modal" onClose=${onClose}
    action=${html`<button class="btn light sm" disabled=${ed.busy} onClick=${ed.save}>${ed.busy ? 'Saving…' : 'Save'}</button>`}>
    <${EditorBody} ed=${ed} onCrop=${setCrop}/>
  <//>`;
}

export function EditProfileInline() {
  const [crop, setCrop] = useState(null);
  const ed = useEditor(null);
  return html`<section class="card form pe-inline">
    ${crop ? html`<div class="pe-crop-h"><b>Edit media</b><span class="grow"></span>
        <button class="btn ghost sm" onClick=${() => setCrop(null)}>Cancel</button><button class="btn light sm" onClick=${() => crop.apply()}>Apply</button></div>
      <${Cropper} job=${crop} onDone=${(r) => { ed.take(crop.kind, r); setCrop(null); }}/>`
    : html`<${EditorBody} ed=${ed} onCrop=${setCrop}/>
      <div class="row end"><button class="btn primary" disabled=${ed.busy} onClick=${ed.save}>${ed.busy ? 'Saving…' : 'Save'}</button></div>`}
  </section>`;
}

/** Form state, media changes and the save call. */
function useEditor(onDone) {
  const { api, me, reloadMe } = useApp();
  const p = me?.profile || {};
  const [f, setF] = useState(() => fieldsOf(p));
  // undefined: keep; '': remove; {url, bytes, type, again?}: new image from the crop step.
  const [avatar, setAvatar] = useState(undefined);
  const [banner, setBanner] = useState(undefined);
  const [spec, setSpec] = useState(null);
  const [busy, setBusy] = useState(false);
  const [avatarRoom, setAvatarRoom] = useState(AVATAR_ROOM_GUESS);
  useEffect(() => { let on = true; loadBannerSpec(api).then((s) => on && setSpec(s)); return () => { on = false; }; }, []);
  useEffect(() => {
    let on = true;
    api.tool('profile', {}).then((d) => { if (on && Number.isInteger(d?.avatarRoom) && d.avatarRoom > 0) setAvatarRoom(Math.min(AVATAR.room, d.avatarRoom)); }, () => {});
    return () => { on = false; };
  }, []);
  const take = (kind, r) => (kind === 'avatar' ? setAvatar(r) : setBanner(r));

  async function save() {
    const topics = f.topics.split(',').map((x) => x.trim().replace(/^[#$]/, '')).filter(Boolean);
    if (f.handle && !HANDLE.test(f.handle)) return toast('Handle: 2–24 lowercase letters, digits or _');
    if (topics.some((t) => !TOPIC.test(t))) return toast('Topics use letters, digits, - and _');
    if (topics.length > 5) return toast('Up to 5 topics');
    const set = { name: f.name, handle: f.handle || undefined, bio: f.bio, topics,
      links: f.links.split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 4) };
    if (avatar !== undefined) set.avatar = avatar === '' ? '' : base64Of(avatar.url);
    if (spec) Object.assign(set, bannerPatch(banner === undefined ? undefined : banner === '' ? '' : base64Of(banner.url)));
    setBusy(true);
    try {
      let tries = avatar?.again ? AVATAR_RETRY.slice() : [];
      for (;;) {
        try { await api.tool('profile', { set }); break; } catch (e) {
          const room = /does not fit/i.test(e?.message || '') && tries.shift();
          const smaller = room && avatar.again(room);
          if (!smaller) throw e;
          set.avatar = base64Of(smaller.url);
        }
      }
      toast('Profile signed and sent');
      setAvatar(undefined); setBanner(undefined);
      invalidate(['profiles', 'directory']);
      await reloadMe?.();
      onDone?.();
    } catch (e) { toast(errText(e)); } finally { setBusy(false); }
  }
  return { p, f, setF, avatar, setAvatar, banner, setBanner, spec, avatarRoom, busy, save, take };
}

function EditorBody({ ed, onCrop }) {
  const { api } = useApp();
  const { p, f, setF, avatar, banner, spec, avatarRoom } = ed;
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const avFile = useRef(null), bnFile = useRef(null);
  const pick = (kind) => async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try { const img = await readImage(file); onCrop(cropJob(kind, img, kind === 'avatar' ? { ...AVATAR, room: avatarRoom } : spec)); } catch (x) { toast(x.message); }
  };
  const bannerShown = banner === '' ? null : banner?.url || (p.banner ? api.bannerUrl(p.banner) : null);
  const hasAvatar = avatar === '' ? false : !!(avatar || p.avatar);
  return html`
    <div class="pe-media">
      <div class="pe-banner">
        ${bannerShown && html`<img src=${bannerShown} alt="" onError=${(e) => { e.target.hidden = true; }}/>`}
        ${spec && html`<div class="pe-btns">
          <button type="button" class="mbtn" aria-label="Add banner photo" data-tip="Add photo" onClick=${() => bnFile.current?.click()}><${Icon} n="camera"/></button>
          ${bannerShown && html`<button type="button" class="mbtn" aria-label="Remove banner photo" data-tip="Remove photo" onClick=${() => ed.setBanner('')}><${Icon} n="x"/></button>`}
          <input ref=${bnFile} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange=${pick('banner')}/>
        </div>`}
      </div>
      <div class="pe-av">
        ${avatar && avatar !== '' ? html`<img class="av" src=${avatar.url} alt=""/>` : html`<${Avatar} p=${avatar === '' ? { ...p, avatar: null } : p} size=${112}/>`}
        <div class="pe-btns">
          <button type="button" class="mbtn" aria-label="Change profile photo" data-tip="Add photo" onClick=${() => avFile.current?.click()}><${Icon} n="camera"/></button>
          ${hasAvatar && html`<button type="button" class="mbtn" aria-label="Remove profile photo" data-tip="Remove photo" onClick=${() => ed.setAvatar('')}><${Icon} n="x"/></button>`}
          <input ref=${avFile} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange=${pick('avatar')}/>
        </div>
      </div>
    </div>
    <p class="pe-note muted sm">${avatar && avatar !== '' ? `New picture: ${avatar.type === 'image/webp' ? 'WebP' : 'PNG'}, ${kb(avatar.bytes)}. ` : ''}${banner && banner !== '' ? `New banner: ${banner.w} × ${banner.h}, ${kb(banner.bytes)}. ` : ''}Pictures are shrunk here (96 × 96, at most 6 KB${spec ? `; banner 3:1, at most ${kb(spec.room)}` : ''}) and signed into your profile, so every node that sees it can show it.</p>
    <label class="field"><span>Name</span><input value=${f.name} maxlength="80" onInput=${set('name')}/></label>
    <label class="field"><span>Bio</span><textarea rows="3" maxlength="160" value=${f.bio} onInput=${set('bio')}></textarea></label>
    <label class="field"><span>Links <span class="muted sm">one per line, up to 4</span></span><textarea rows="2" value=${f.links} onInput=${set('links')}></textarea></label>
    <label class="field"><span>Handle <span class="muted sm">2–24 lowercase letters, digits or _</span></span><input value=${f.handle} maxlength="24" pattern="[a-z0-9_]{2,24}" autocapitalize="none" spellcheck="false" title="2–24 lowercase letters, digits or _" onInput=${(e) => setF({ ...f, handle: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })}/></label>
    <label class="field"><span>Topics <span class="muted sm">up to 5, comma separated</span></span><input value=${f.topics} placeholder="agents, defi, trac" onInput=${set('topics')}/></label>`;
}

/** A crop job: the image and its output spec; the Cropper fills in `apply` for the dialog's Apply button. */
const cropJob = (kind, img, spec) => ({ kind, img, spec, apply: () => {} });

/** Drag to move, wheel / slider / keys to zoom. The frame is the output shape (circle for the picture, 3:1 for the banner). */
function Cropper({ job, onDone }) {
  const { img, spec, kind } = job;
  const round = kind === 'avatar';
  const VW = round ? 360 : 600, VH = round ? 360 : 200;
  const size = { w: img.naturalWidth, h: img.naturalHeight };
  const [st, setSt] = useState(() => ({ zoom: 1, x: size.w / 2, y: size.h / 2 }));
  const cv = useRef(null), drag = useRef(null);
  const fix = (s) => ({ ...s, ...clampCenter(size, spec.w, spec.h, s.zoom, s.x, s.y) });
  useEffect(() => { const g = cv.current?.getContext('2d'); if (g) drawCrop(g, img, size, VW, VH, fix(st)); }, [st]);

  const paint = (s) => (w, h) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    drawCrop(/** @type {CanvasRenderingContext2D} */ (c.getContext('2d')), img, size, w, h, s);
    return c;
  };
  job.apply = () => {
    const s = fix(st);
    const r = encodeCrop(paint(s), spec);
    if (!r) { toast('This browser cannot make this picture small enough. Try a simpler picture.'); return; }
    // The avatar may need to shrink further if the rest of the card leaves less room (see AVATAR_RETRY).
    onDone(round ? { ...r, again: (room) => encodeCrop(paint(s), { ...spec, room }) } : r);
  };
  const zoomTo = (z) => setSt((s) => fix({ ...s, zoom: Math.min(4, Math.max(1, z)) }));
  const down = (e) => { e.currentTarget.setPointerCapture(e.pointerId); drag.current = { id: e.pointerId, px: e.clientX, py: e.clientY, x: st.x, y: st.y, k: VW / e.currentTarget.getBoundingClientRect().width }; };
  const move = (e) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    // Frame pixels on screen → output pixels → image pixels.
    const s = (VW / spec.w) * Math.max(spec.w / size.w, spec.h / size.h) * st.zoom;
    setSt((o) => fix({ ...o, x: d.x - (e.clientX - d.px) * d.k / s, y: d.y - (e.clientY - d.py) * d.k / s }));
  };
  const up = () => { drag.current = null; };
  const key = (e) => {
    const step = 20 / ((VW / spec.w) * Math.max(spec.w / size.w, spec.h / size.h) * st.zoom);
    const m = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (m) { e.preventDefault(); setSt((o) => fix({ ...o, x: o.x + m[0], y: o.y + m[1] })); }
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomTo(st.zoom + 0.1); }
    else if (e.key === '-') { e.preventDefault(); zoomTo(st.zoom - 0.1); }
    else if (e.key === 'Enter') { e.preventDefault(); job.apply(); }
  };
  return html`<div class="crop">
    <div class=${'crop-w' + (round ? ' sq' : '')}>
      <div class="crop-box">
        <canvas ref=${cv} width=${VW} height=${VH} tabindex="0" aria-label=${(round ? 'Profile photo' : 'Banner') + ': drag or use arrow keys to move, + and - to zoom'}
          onPointerDown=${down} onPointerMove=${move} onPointerUp=${up} onPointerCancel=${up} onKeyDown=${key}
          onWheel=${(e) => { e.preventDefault(); zoomTo(st.zoom * (e.deltaY < 0 ? 1.06 : 1 / 1.06)); }}></canvas>
        <span class=${'crop-frame' + (round ? ' round' : '')} aria-hidden="true"></span>
      </div>
    </div>
    <div class="zoom">
      <button type="button" class="iconbtn" aria-label="Zoom out" onClick=${() => zoomTo(st.zoom - 0.2)}><${Icon} n="search" cls="s"/></button>
      <input type="range" min="1" max="4" step="0.01" value=${st.zoom} aria-label="Zoom" onInput=${(e) => zoomTo(+e.target.value)}/>
      <button type="button" class="iconbtn" aria-label="Zoom in" onClick=${() => zoomTo(st.zoom + 0.2)}><${Icon} n="search"/></button>
    </div>
    <p class="muted sm">${round ? 'Shown as a circle, 96 × 96.' : `Shown 3:1, up to ${spec.w} × ${spec.h}.`} Nothing is sent until you save the profile.</p>
  </div>`;
}
