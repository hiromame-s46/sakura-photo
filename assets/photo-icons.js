'use strict';

// 櫻フォト専用の24pxグリッド。輪郭の中だけ、同じ色を薄く重ねる。
const photoIcons = (() => {
  const paths = {
    "alert-circle": "M12 3A9 9 0 1 0 12.01 3ZM12 7V13M12 16.5h.1",
    "alert-triangle": "M9 5Q12 0 15 5L21 16Q24 21 17 21H7Q0 21 3 16ZM12 9V13M12 17h.1",
    "arrow-bend": "M3 4Q14 4 18 19M13 16Q17 20 18 20T21 14",
    "arrow-left": "M20 12Q12 11.5 4 12M10 6Q4 11 4 12T10 18",
    "arrow-left-right": "M3 8.5Q8 8 19.5 8.3C21 8.3 21.5 7.3 20.6 6.4L17 3.2M21 15.5Q16 16 4.5 15.7C3 15.7 2.5 16.7 3.4 17.6L7 20.8",
    "arrow-right": "M4 12Q12 11.5 20 12M14 6Q20 11 20 12T14 18",
    "arrow-up-right": "M5 19Q12 11 18.4 5.5M8 5.3C11 5 16 4.7 18 5Q19 5.2 19 7.3L18.8 16",
    "backspace": "M3 10L8 5Q9 4 13 4H16Q22 4 22 10V14Q22 20 16 20H13Q9 20 8 19L3 14Q1 12 3 10ZM11 9L17 15M17 9L11 15",
    "badge-check": "M8 5Q12 0 16 5Q22 5 20 12Q23 18 16 19Q12 24 8 19Q1 18 4 12Q2 5 8 5ZM8 12L11 15L16 9",
    "bell": "M12 3Q6 3 6 10C6 14 0 17 7 17H17C24 17 18 14 18 10Q18 3 12 3ZM10 20Q12 22 14 20",
    "bookmark": "M5 9Q4 2 12 3Q20 2 19 9V19Q19 23 15 19Q12 16 9 19Q5 23 5 19Z",
    "calendar-clock": "M11 21H9Q3 21 3 15V10Q2 5 8 5H16Q22 5 21 10H3M8 3V7M16 3V7M17 12A5 5 0 1 0 17.01 12ZM17 15V17L19 18",
    "calendar-days": "M3 10Q2 5 8 5H16Q22 5 21 10V15Q22 21 16 21H9Q3 21 3 15ZM3 10H21M8 3V7M16 3V7M8 15h1M14 15h1",
    "camera": "M3 9.4C3.8 7.4 6.1 7.4 7 6.9C8.5 6.2 7.7 3.7 12 3.7S15.5 6.2 17 6.9C19.5 7.9 21.8 6.5 21.8 13.2C21.8 19.7 19.3 20.5 12 20.5S2.2 19.5 2.2 13.2Q2.2 10.8 3 9.4ZM12 9.3A3.7 3.7 0 1 0 12.01 9.3Z",
    "check": "M4.6 12C6.4 13.3 7.8 15 9 16.1Q10 17.3 11.1 15.9Q15 11.2 19.6 6.9",
    "chevron-down": "M6 9Q11 15 12 15T18 9",
    "chevron-up": "M6 15Q11 9 12 9T18 15",
    "chevron-left": "M15 6Q9 11 9 12T15 18",
    "chevron-right": "M9 6Q15 11 15 12T9 18",
    "cloud": "M8 19C0 20 0 9 6 10C7 1 19 3 18 10C24 10 23 20 16 19H8",
    "cloud-upload": "M8 19C0 20 0 9 6 10C7 1 19 3 18 10C24 10 23 20 16 19M12 21V11L9 14M12 11L15 14",
    "crop": "M6 3V14Q6 19 11 18H21M3 6H14Q19 5 18 11V21",
    "download": "M12 3V15M7 11Q11 16 12 16T17 11M3 15Q2 22 9 21H15Q22 22 21 15",
    "eye": "M2.8 10.7C8.4 2.3 15.6 2.3 21.2 10.7Q22 12 21.2 13.3C15.6 21.7 8.4 21.7 2.8 13.3Q2 12 2.8 10.7ZM12 9A3 3 0 1 0 12.01 9Z",
    "eye-off": "M2.8 10.7C8.4 2.3 15.6 2.3 21.2 10.7Q22 12 21.2 13.3C15.6 21.7 8.4 21.7 2.8 13.3Q2 12 2.8 10.7ZM12 9A3 3 0 1 0 12.01 9ZM4 3L20 21",
    "flower": "M12 5.1C14.6.4 21.9 4.2 18.5 9.1C24.9 9.1 23.3 17.6 17.7 16.3C20.3 22.4 11.5 24 12 18.9C10.1 24.2 3.4 21.1 6.2 16.2C.4 17.6-.3 9.3 5.7 9.2C2.3 4.2 9.2.4 12 5.1ZM12 9.1A2.7 2.7 0 1 0 12.01 9.1Z",
    "file": "M12 3Q21 2 21 10V14Q21 22 12 21Q3 22 3 14V10Q3 2 12 3ZM8 8H16M8 12H16M8 16H13",
    "flag": "M5 21Q4.6 13 5 6C5 4.7 6.5 3.8 8.9 3.6C13 3 14.6 6.8 19 4.6Q21 3.7 20.8 6L20.2 12.7Q20.1 14.1 18.9 14.6C13 17.1 11.7 11.8 5.2 15.4",
    "folder-cloud": "M3 9Q2 4 7 4H8Q10 4 11.5 6H17Q22 5.5 21 12V15Q21 21 15 20.5H9Q2 21 3 14ZM9 17C6 17 6 13 9 13Q10 8.5 14 11Q15 11.5 15 13C18 13 18 17 15 17Z",
    "grid-3x3": "M12 3C5 3 2.9 4.9 2.9 12S5 21 12 21S21.1 19.1 21.1 12S19 3 12 3ZM9 3.7V20.3M15 3.7V20.3M3.7 9H20.3M3.7 15H20.3",
    "heart": "M12 20.8C9.9 20.8 2.4 14 2.4 8.7C2.4 3 9 2.3 11.3 6.1Q12 7.2 12.7 6.1C15 2.3 21.6 3 21.6 8.7C21.6 14 14.1 20.8 12 20.8Z",
    "history": "M4 10C5.6 1.3 18.1.6 20.3 9.1C23.5 19.9 9.7 25.1 4.4 16.8M3 5.4C2.5 10.8 2.9 11 8.1 9.4M12 7.7V11.3Q12 12.1 12.7 12.5L15.2 14.2",
    "image": "M12 3C5 3 2.9 4.9 2.9 12S5 21 12 21S21.1 19.1 21.1 12S19 3 12 3ZM3.5 16.8C5.9 12.6 9.5 11.6 11.7 14C15.6 18.3 17.1 12.2 20.7 12.6M15.2 8.3h.4",
    "image-plus": "M10.6 3C4.3 2.9 2.8 5.1 2.8 12S4.7 21 12 21S21 18.9 21 12.6M3.6 16.2C5.7 13.6 8.9 11.7 11.9 14.4C15.2 17.6 16.6 14.2 20.6 14.2M14.4 6.5Q18 6.2 21.6 6.5M18 2.9Q17.7 6.5 18 10.1M8.4 8.3h.3",
    "images": "M7 10C7 4.3 8.5 2.8 14.2 2.8S21.6 4.2 21.6 10S20.1 17.4 14.2 17.4S7 15.8 7 10ZM3.2 8.2C2.3 18.9 4.5 21.9 15.8 21M7.9 14C9.2 11.9 11.3 10.8 13.2 12.3C15.6 14.1 17.3 10.8 20.9 10.9M16.6 7.1h.3",
    "key-round": "M10 13C6 6 16 0 20 6Q24 15 13 16L8 21H3V17ZM16 8h.3",
    "layout-grid": "M7 3.5a3.5 3.5 0 1 0 .01 0ZM7 13.5a3.5 3.5 0 1 0 .01 0ZM17 3.5a3.5 3.5 0 1 0 .01 0ZM17 13.5a3.5 3.5 0 1 0 .01 0Z",
    "link": "M9 10L14 5C20 0 25 9 18 13M15 14L10 19C4 24 -1 15 6 11M9 15L15 9",
    "list-plus": "M4 5H17M4 12H10M4 19H9M17 11V21M12 16H22",
    "lock": "M7 10Q6 2 12 3Q18 2 17 10M12 10Q21 9 20 16Q20 22 12 21Q4 22 4 16Q3 9 12 10ZM12 15V17",
    "log-in": "M12 3Q21 2 20 9V15Q21 22 12 21M3 12H15L10 7M15 12L10 17",
    "log-out": "M12 3Q3 2 4 9V15Q3 22 12 21M10 12H22L17 7M22 12L17 17",
    "mail": "M12 3Q21 2 21 10V14Q21 22 12 21Q3 22 3 14V10Q3 2 12 3ZM4 7Q10 13 12 13T20 7",
    "message-circle": "M4.2 16.3C-1.5 8.2 6 2.4 12.2 3C18 2.8 21.8 6.4 21.8 11.3C21.8 17.1 17 20 11.3 19.7C9.4 19.6 8.2 21 5.3 21.1Q3.4 21.1 4.1 19.4Q4.9 17.7 4.2 16.3ZM8 9.6Q12 9.3 16 9.6M8 13.6H13",
    "minus": "M4 12Q12 11.5 20 12",
    "more": "M5 12h.1M12 12h.1M19 12h.1",
    "ok": "M12 3A9 9 0 1 0 12.01 3ZM8 12L11 15L16 9",
    "pause": "M8 5V19M16 5V19",
    "pencil": "M4 16L15 5Q18 2 20 5Q22 7 19 10L9 20Q2 23 4 16ZM13 7L18 12",
    "play": "M6 7Q6 1 12 5L19 10Q22 12 19 14L12 19Q6 23 6 17Z",
    "plus": "M12 4Q11.5 12 12 20M4 12Q12 11.5 20 12",
    "qr-code": "M6 3Q3 3 3 6Q3 10 6 10Q10 10 10 6Q10 3 6 3ZM18 3Q14 3 14 6Q14 10 18 10Q21 10 21 6Q21 3 18 3ZM6 14Q3 14 3 18Q3 21 6 21Q10 21 10 18Q10 14 6 14ZM14 14V17H17V21H21M21 14h.1M14 21h.1",
    "refresh-cw": "M3 11Q6 -3 20 8L20 4M20 8H15M21 13Q18 27 4 16V20M4 16H9",
    "rotate-ccw": "M4 10C6 0 21 2 21 12C21 21 10 24 5 17M3 5Q2 11 4 10L9 9",
    "rotate-cw": "M20 10C18 0 3 2 3 12C3 21 14 24 19 17M21 5Q22 11 20 10L15 9",
    "scan": "M3 8Q2 2 8 3M16 3Q22 2 21 8M21 16Q22 22 16 21M8 21Q2 22 3 16M5 12H19",
    "search": "M10.5 3.5A7.1 7.1 0 1 0 10.51 3.5ZM16 16Q19 18 21 21",
    "send": "M4 9L18 3Q23 1 21 7L16 20Q14 23 12 19L10 14L4 12Q1 11 4 9ZM10 14L15 9",
    "settings": "M9 4Q12 .5 15 4Q15.8 5.3 17.5 5Q21 4.9 20 9Q19.7 10.3 21 11.5Q23.4 14 20 16Q18.7 16.5 18.6 18Q18 22 14.5 20.3Q12 19.3 10 20.5Q6 22 5.3 18Q5 16.4 3.7 16Q.5 14.4 3 11.4Q4.3 10.3 4 8.5Q3 5 6.7 5Q8 5.2 9 4ZM12 8.6A3.6 3.6 0 1 0 12.01 8.6Z",
    "shield": "M12 2Q16 4 20 5Q22 17 12 22Q2 17 4 5Q8 4 12 2Z",
    "shield-check": "M12 2Q16 4 20 5Q22 17 12 22Q2 17 4 5Q8 4 12 2ZM8 11L11 14L16 9",
    "sliders-horizontal": "M3 7H6M12 7H21M9 4A3 3 0 1 0 9.01 4ZM3 17H12M18 17H21M15 14A3 3 0 1 0 15.01 14Z",
    "smartphone": "M12 2Q20 1 19 8V16Q20 23 12 22Q4 23 5 16V8Q4 1 12 2ZM11 18H13",
    "social-github": "M11 21V18Q11 16 12 16C7 16 4.5 13.5 5 10Q5 8 6 7Q5 5 6 3.5Q7 3 10 5Q12 4.5 15 5Q18 3 19 3.5Q19.5 5 19 7Q20.5 9 20 12Q19.5 15 15 16Q16 17 16 19V21M11 19C5 20 6 16 3 16",
    "social-instagram": "M12 3Q21 2 21 10V14Q21 22 12 21Q3 22 3 14V10Q3 2 12 3ZM12 8.2A3.8 3.8 0 1 0 12.01 8.2ZM17 7H17.1",
    "social-threads": "M19.5 8Q18 2.5 12 3Q3.5 3 4 12Q4 21.5 13 21C23 20.5 22 11 13 11C6 11 7 17 11 17C16 17 16.5 7 11.5 7Q9.5 7 8.5 8.5",
    "social-tiktok": "M14 14.5C14 23 3 22.5 4 15Q4.5 10.5 9 10.5M14 14.5V4Q14 2.5 15 3.5Q16 7.5 20.5 8M8.5 15.5H9",
    "social-x": "M5 4Q4 4 5 5.5L15 19Q16 20.5 19.5 20L8.5 5Q8 4 5 4ZM4 20L10.5 12.5M13.5 11L19.5 4",
    "star": "M9.4 5Q12 .3 14.6 5L16 7.7L19.3 8.2Q23.8 9.1 20.3 12.8L18 15.1L18.5 18.7Q19 23 14.8 20.7L12 19.2L9.2 20.7Q5 23 5.5 18.7L6 15.1L3.7 12.8Q.2 9.1 4.7 8.2L8 7.7Z",
    "table": "M12 3C5 3 2.9 4.9 2.9 12S5 21 12 21S21.1 19.1 21.1 12S19 3 12 3ZM3.7 9H20.3M3.7 15H20.3M9.6 9V20.6",
    "trash-2": "M3 6Q12 5 21 6M9 5Q12 0 15 5M5 7L6 16Q6 22 12 21Q18 22 18 16L19 7M10 11V16M14 11V16",
    "unlink": "M12 7L15 4Q24 2 20 11L17 14M7 10L4 13Q0 23 10 20L12 18M4 3L20 21",
    "upload": "M12 15V4M7 8Q11 3 12 3T17 8M3 15Q2 22 9 21H15Q22 22 21 15",
    "x": "M6 6Q12 11 18 18M18 6Q13 12 6 18",
    "zoom-in": "M10.5 3.5A7.1 7.1 0 1 0 10.51 3.5ZM16 16Q19 18 21 21M7 11H14M10.5 7.5V14.5",
    "zoom-out": "M10.5 3.5A7.1 7.1 0 1 0 10.51 3.5ZM16 16Q19 18 21 21M7 11H14",
  };
  const tinted = new Set([
    'alert-triangle', 'badge-check', 'bell', 'bookmark', 'calendar-days', 'camera', 'cloud',
    'eye', 'file', 'flower', 'folder-cloud', 'flag', 'grid-3x3', 'heart', 'image', 'images',
    'image-plus', 'key-round', 'layout-grid', 'social-instagram', 'social-x',
    'lock', 'mail', 'message-circle', 'play', 'qr-code', 'search', 'send', 'settings', 'shield',
    'shield-check', 'smartphone', 'star', 'table', 'zoom-in', 'zoom-out',
  ]);
  const templates = new Map();
  function create(name) {
    if (!Object.hasOwn(paths, name)) throw new Error('Unknown photo icon: ' + name);
    if (!templates.has(name)) {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      const attrs = {
        viewBox: '0 0 24 24', width: 24, height: 24, 'aria-hidden': true, focusable: false,
        class: 'photo-icon photo-icon-' + name, fill: 'none', stroke: 'currentColor',
        'stroke-width': name === 'more' ? 3.5 : 2.05,
        'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      };
      for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, value);
      if (tinted.has(name)) {
        const shade = document.createElementNS(ns, 'path');
        shade.setAttribute('d', paths[name].split('Z')[0] + 'Z');
        shade.setAttribute('fill', 'currentColor');
        shade.setAttribute('fill-opacity', '.12');
        shade.setAttribute('stroke', 'none');
        svg.append(shade);
      }
      const line = document.createElementNS(ns, 'path');
      line.setAttribute('d', paths[name]);
      svg.append(line);
      templates.set(name, svg);
    }
    return templates.get(name).cloneNode(true);
  }
  function refresh(root = document) {
    for (const placeholder of root.querySelectorAll('i[data-photo-icon]')) {
      const svg = create(placeholder.dataset.photoIcon);
      for (const attr of placeholder.attributes) {
        if (attr.name === 'class') svg.classList.add(...placeholder.classList);
        else if (attr.name !== 'data-photo-icon') svg.setAttribute(attr.name, attr.value);
      }
      placeholder.replaceWith(svg);
    }
  }
  // Templates only accept keys from the fixed list above.
  return { create, refresh, markup: name => create(name).outerHTML };
})();

// Deferred script. Render static navigation before loading individual views.
photoIcons.refresh();
