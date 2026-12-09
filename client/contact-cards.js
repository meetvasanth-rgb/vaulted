/* Contact previews are derived on-device from the existing encrypted attachment.
 * No address-book lookup, remote avatar request, or additional persistence. */
(function(root) {
  'use strict';
  const escape = value => String(value || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function isVCard(mime, name) {
    return /^(?:text\/(?:x-)?vcard|text\/directory|application\/(?:vcard|x-vcard))$/i.test(String(mime || '').split(';')[0].trim()) || /\.vcf$/i.test(String(name || ''));
  }
  function unescapeText(value) {
    return value.replace(/\\([nN,;\\])/g, (_, c) => /n/i.test(c) ? '\n' : c).replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 500);
  }
  function parse(base64) {
    if (typeof base64 !== 'string' || base64.length > 12 * 1024 * 1024) return [];
    try {
      const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
      const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes).replace(/=\r?\n/g, '').replace(/\r?\n[ \t]/g, '');
      const contacts = []; let card = null;
      for (const line of text.split(/\r\n|\n|\r/)) {
        if (/^BEGIN:VCARD$/i.test(line)) { card = {name:'', phones:[], emails:[], company:''}; continue; }
        if (/^END:VCARD$/i.test(line)) {
          if (card) { card.name ||= card.phones[0] || card.emails[0] || 'Shared contact'; contacts.push(card); }
          card = null; if (contacts.length >= 50) break; continue;
        }
        if (!card) continue;
        const colon = line.indexOf(':'); if (colon < 1) continue;
        const header = line.slice(0, colon); const key = header.split(';')[0].split('.').pop().toUpperCase();
        let value = line.slice(colon + 1);
        if (/ENCODING=QUOTED-PRINTABLE/i.test(header)) {
          value = new TextDecoder().decode(Uint8Array.from(Array.from(value.matchAll(/=([a-f0-9]{2})|([^=])/gi), m => m[1] ? parseInt(m[1], 16) : m[2].charCodeAt(0))));
        }
        if (key === 'N' && !card.name) {
          const parts = value.split(/(?<!\\);/).map(unescapeText);
          card.name = [parts[3], parts[1], parts[2], parts[0], parts[4]].filter(Boolean).join(' ');
        }
        else if (key === 'FN') card.name = unescapeText(value);
        else if (key === 'TEL' && card.phones.length < 20) card.phones.push(unescapeText(value.replace(/^tel:/i, '')));
        else if (key === 'EMAIL' && card.emails.length < 20) card.emails.push(unescapeText(value.replace(/^mailto:/i, '')));
        else if (key === 'ORG') card.company = unescapeText(value).replace(/;/g, ' ');
      }
      return contacts;
    } catch (_) { return []; }
  }
  function render(base64, id, scope) {
    const contacts = parse(base64); const first = contacts[0];
    const name = first?.name || 'Contact card';
    const details = contacts.map((c, index) => `<section class="contact-card-detail"><strong>${escape(c.name)}</strong>${[...c.phones, ...c.emails, c.company].filter(Boolean).map(v => `<span>${escape(v)}</span>`).join('')}${index ? `<button type="button" data-contact-add="${index}">Add contact</button>` : ''}</section>`).join('');
    return `<div class="msg-contact-card" data-contact-id="${escape(id)}" data-contact-scope="${escape(scope)}"><details><summary><span class="contact-card-avatar" aria-hidden="true">${escape(Array.from(name.trim())[0]?.toUpperCase() || '?')}</span><span class="contact-card-name"><strong>${escape(name)}</strong><small>${escape(contacts.length > 1 ? contacts.length + ' contacts' : first?.phones[0] || first?.emails[0] || 'Shared contact')}</small></span><span aria-hidden="true">›</span></summary><div class="contact-card-details">${details || '<p>This contact could not be previewed.</p>'}</div></details><div class="contact-card-actions"><button type="button" data-contact-view>View contact${contacts.length > 1 ? 's' : ''}</button><button type="button" data-contact-add="0" ${first ? '' : 'disabled'}>Add contact</button></div></div>`;
  }
  const api = {isVCard, parse, render};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VaultlixContacts = api;
})(typeof window === 'object' ? window : globalThis);
