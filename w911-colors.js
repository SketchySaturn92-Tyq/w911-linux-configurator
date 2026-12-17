// Color drafts belong to one loaded profile. Keep device bytes independent of the DOM.
const W911Colors = (() => {
  const hex = rgb => "#" + Array.from(rgb, v => v.toString(16).padStart(2, "0")).join("").toUpperCase();
  function parse(value) {
    const match = /^#?([a-f0-9]{6})$/i.exec(value.trim());
    return match && match[1].match(/../g).map(pair => parseInt(pair, 16));
  }

  // The same permutation encodes UI RGB to wire GRB and decodes it back.
  // Keep backups, device state and diagnostics in the original wire order.
  function convertRecord(record, order) {
    if (!record || order !== "GRB") return record;
    if (record.length !== 25) throw new Error("灯光数据不完整，请重新读取");
    const out = Uint8Array.from(record);
    for (let i = 4; i < 25; i += 3) {
      out[i] = record[i + 1];
      out[i + 1] = record[i];
    }
    return out;
  }

  function draft(record) {
    if (record?.length !== 25) throw new Error("灯光数据不完整，请重新读取");
    const data = Uint8Array.from(record);
    let slot = 0;
    while (slot < 7 && !(data[3] & (1 << slot))) slot++;
    if (slot === 7) slot = 0;
    return {
      data, slot,
      rgb() { return data.slice(4 + this.slot * 3, 7 + this.slot * 3); },
      set(rgb) {
        data.set(rgb, 4 + this.slot * 3);
        data[3] |= 1 << this.slot;
      },
      encode(constant, fill) {
        const out = data.slice();
        if (constant) out[3] = (data[3] & 128) | (1 << this.slot);
        if (!(out[3] & 127)) throw new Error("请至少启用一个颜色");
        if (fill) for (let i = 0; i < 7; i++) out.set(this.rgb(), 4 + i * 3);
        return out;
      }
    };
  }

  function solidRecord(record, rgb, brightness, speedFirst) {
    const target = draft(record);
    target.set(rgb);
    const out = target.encode(true, true);
    out[speedFirst ? 2 : 0] = speedFirst ? 5 - brightness : brightness;
    return out;
  }

  function mount(root, changed) {
    const find = selector => root.querySelector(selector);
    const presets = ["FF0000","FF8000","FFDD00","00FF00","00FFFF","007AFF","0000FF","AB45FF","FF0080","FFFFFF","000000"];
    root.innerHTML = `
      <div class="palette">
        <label id="lt-preview"><input type="color" aria-label="选择自定义颜色"><span>自定义颜色</span></label>
        <div class="mix">
          <div class="swatches">${presets.map(c => `<button type="button" aria-label="#${c}" title="#${c}" style="background:#${c}"></button>`).join("")}</div>
          ${["R","G","B"].map(c => `<label>${c}<input type="range" min="0" max="255"><output></output></label>`).join("")}
        </div>
        <div class="color-value">
          <label>HEX<input id="lt-hex" spellcheck="false" autocomplete="off" maxlength="7" placeholder="#RRGGBB"></label>
          <button id="lt-solid" class="primary" type="button">写入当前颜色</button>
        </div>
      </div>
      <div class="color-slots"></div>`;
    const input = find("#lt-hex");
    const custom = find("#lt-preview input");
    const sliders = Array.from(root.querySelectorAll("input[type=range]"));
    const slots = find(".color-slots");
    let current, single;
    function refresh(typing = false) {
      const rgb = current.rgb();
      if (!typing) input.value = hex(rgb);
      input.setCustomValidity("");
      custom.value = hex(rgb);
      find("#lt-preview").style.background = hex(rgb);
      sliders.forEach((s, i) => {
        s.value = rgb[i];
        s.nextElementSibling.textContent = rgb[i];
      });
      slots.hidden = single;
      Array.from(slots.children).forEach((el, i) => {
        el.firstChild.style.background = hex(current.data.slice(4 + i * 3, 7 + i * 3));
        el.firstChild.setAttribute("aria-pressed", String(i === current.slot));
        el.lastChild.checked = !!(current.data[3] & (1 << i));
      });
    }
    for (let i = 0; i < 7; i++) {
      const el = document.createElement("div");
      el.innerHTML = `<button type="button" aria-label="编辑颜色 ${i+1}"></button><span>${i+1}</span><input type="checkbox" aria-label="启用颜色 ${i+1}">`;
      el.firstChild.onclick = () => { current.slot = i; refresh(); };
      el.lastChild.onchange = e => {
        if (e.target.checked) current.data[3] |= 1 << i;
        else current.data[3] &= ~(1 << i);
        changed();
      };
      slots.append(el);
    }
    function edit(rgb, typing = false) {
      changed();
      if (!rgb) return input.setCustomValidity("请填写六位十六进制颜色");
      current.set(rgb);
      refresh(typing);
    }
    custom.oninput = custom.onchange = () => edit(parse(custom.value));
    input.oninput = () => edit(parse(input.value), true);
    sliders.forEach(s => s.oninput = () => edit(sliders.map(el => Number(el.value))));
    find(".swatches").onclick = e => { if (e.target.title) edit(parse(e.target.title)); };
    return {
      show(value, constant) { current = value; single = constant; refresh(); },
      valid: () => input.reportValidity()
    };
  }
  return { mount, draft, hex, parse, solidRecord, convertRecord };
})();
