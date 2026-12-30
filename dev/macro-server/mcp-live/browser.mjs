// The person and their browser, simulated: opens the page prepared by Macro, signs in
// with a synthetic name on the pages of the authority, accepts, and follows the last
// redirect to the loopback listener. Usage: node browser.mjs AUTHORITY_PEM PAGE [--refuse]
import { readFileSync } from 'node:fs';
import { get as clear } from 'node:http';
import { request } from 'node:https';

const [, , authority, page, refuse] = process.argv;
const ca = readFileSync(authority);
const cookies = new Map();

function open(url, form) {
  const body = form && new URLSearchParams(form).toString();
  const headers = { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '), accept: 'text/html' };
  if (body) Object.assign(headers, { 'content-type': 'application/x-www-form-urlencoded', 'content-length': body.length });
  return new Promise((done, failed) => {
    const sent = request(url, {
      ca, headers, method: body ? 'POST' : 'GET',
      lookup: (_name, options, found) => options.all ? found(null, [{ address: '127.0.0.1', family: 4 }]) : found(null, '127.0.0.1', 4),
    }, async answer => {
      for (const cookie of answer.headers['set-cookie'] ?? []) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie);
        if (value) cookies.set(name, value); else cookies.delete(name);
      }
      let text = '';
      for await (const part of answer) text += part;
      done({ status: answer.statusCode, location: answer.headers.location, text });
    });
    sent.on('error', failed);
    sent.end(body);
  });
}

let url = page;
let form;
for (let step = 0; step < 20; step += 1) {
  if (url.startsWith('http://127.0.0.1:')) {
    await new Promise((done, failed) => clear(url, answer => answer.resume().on('end', done)).on('error', failed));
    process.exit(0);
  }
  const { status, location, text } = await open(url, form);
  form = undefined;
  if (location) { url = new URL(location, url).href; continue; }
  const prompt = /name="prompt" value="(\w+)"/.exec(text)?.[1];
  if (status !== 200 || !prompt) throw new Error(`unexpected page: ${status} ${text.replace(/<style[\s\S]*?<\/style>|<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300)}`);
  if (refuse) { url = new URL(/href="([^"]+\/abort)"/.exec(text)[1], url).href; continue; }
  url = new URL(/action="([^"]+)"/.exec(text)[1], url).href;
  form = { prompt, login: 'synthetic-person', password: 'synthetic' };
}
throw new Error('too many pages');
