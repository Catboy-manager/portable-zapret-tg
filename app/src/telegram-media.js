const fs = require('fs');
const path = require('path');

const LIST_REL = path.join('runtime', 'lists', 'list-general-user.txt');
const REDACTED = '[REDACTED]';
const SECRET_LIKE = /[@?=]|(?:token|secret|password|passwd|authorization|cookie|api[_-]?key)/i;
const PATH_LIKE = /[\\/:\s]/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;

function reject(reason, text) {
  return { ok: false, added: false, reason, message: text };
}

function normalizeHostname(value) {
  if (typeof value !== 'string') return null;
  const host = value.trim().toLowerCase();
  if (!host || host.length > 253) return null;
  const labels = host.split('.');
  if (labels.length < 2) return null;
  if (!labels.every(label => label && LABEL.test(label))) return null;
  if (!TLD.test(labels[labels.length - 1])) return null;
  return host;
}

// Appends a user-supplied Cloudflare hostname to zapret's user list. The raw
// input is never returned or logged; callers only see a redacted placeholder.
function appendCfDomain(appRoot, domain) {
  const raw = typeof domain === 'string' ? domain.trim() : '';
  if (!raw) {
    return reject('invalid-hostname', `Домен ${REDACTED} пустой; нужен hostname без схемы, пути и параметров`);
  }
  if (SECRET_LIKE.test(raw) || PATH_LIKE.test(raw)) {
    return reject('secret-like-input', `Ввод ${REDACTED} похож на секрет или путь; домен не добавлен`);
  }

  const host = normalizeHostname(raw);
  if (!host) {
    return reject('invalid-hostname', `Некорректный домен ${REDACTED}: нужен hostname без схемы, пути и параметров`);
  }
  if (typeof appRoot !== 'string' || !appRoot) {
    return reject('missing-list', `Файл list-general-user.txt не найден; домен ${REDACTED} не добавлен`);
  }

  const file = path.join(appRoot, LIST_REL);
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return reject('missing-list', `Файл list-general-user.txt не найден; домен ${REDACTED} не добавлен`);
  }

  const existing = new Set(
    content.split(/\r?\n/).map(line => line.trim().toLowerCase()).filter(Boolean)
  );
  if (existing.has(host)) {
    return { ok: true, added: false, reason: 'duplicate', message: `Домен ${REDACTED} уже есть в list-general-user.txt` };
  }

  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const prefix = content.length && !content.endsWith('\n') ? eol : '';
  try {
    fs.appendFileSync(file, `${prefix}${host}${eol}`, 'utf8');
  } catch {
    return reject('write-failed', `Не удалось записать домен ${REDACTED} в list-general-user.txt`);
  }
  return { ok: true, added: true, reason: 'added', message: `Домен ${REDACTED} добавлен в list-general-user.txt` };
}

module.exports = { appendCfDomain };
