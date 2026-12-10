import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, truncateSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { PDFDocument } from 'pdf-lib';
import { createApp } from '../../server/index.mjs';

const html = readFileSync('dist/index.html','utf8');
const entry = html.match(/<script[^>]*src="\.\/([^"]+)"/)[1];
assert.ok(gzipSync(readFileSync('dist/'+entry)).length < 120000, 'Initial JS gzip budget exceeded');
if (!process.env.QA_DATA_DIR) throw Error('Set QA_DATA_DIR to a temporary directory');
const app = createApp({publicDir:process.cwd()+'/dist', dataDir:process.env.QA_DATA_DIR, allowNetworkTools:false});
const handler = (req,res) => {
  if (!req.url.startsWith('/qa/')) { res.writeHead(404).end(); return; }
  req.url = req.url.slice(3);
  app(req,res);
};
const http = createServer(handler);
await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
const base = 'http://127.0.0.1:'+http.address().port+'/qa/';
// A non-loopback address is not a secure context, like Home Assistant opened over LAN HTTP.
const lanIp = Object.values(networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal)?.address;
const lan = lanIp ? createServer(handler) : null;
if (lan) await new Promise(resolve=>lan.listen(0,lanIp,resolve));
const lanBase = lan ? 'http://'+lanIp+':'+lan.address().port+'/qa/' : '';
let browser;
try {
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_BIN, headless:true, args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu']});
  const page = await browser.newPage({viewport:{width:390,height:844},hasTouch:true,reducedMotion:'reduce'});
  const errors = [];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/prefs',async route=>{ await new Promise(resolve=>setTimeout(resolve,150));await route.fulfill({json:{lang:'ko',favorites:[],hiddenTools:[],theme:'system'}}); });
  const open = async id => { await page.goto(base+'#/tool/'+id); await page.locator('h1').last().waitFor(); };
  await open('file-checksum');
  const input = page.locator('input[type=file]');
  await input.setInputFiles({name:'abc.txt',mimeType:'text/plain',buffer:Buffer.from('abc')});
  await page.getByText('900150983cd24fb0d6963f7d28e17f72',{exact:true}).waitFor();
  mkdirSync(process.env.QA_DATA_DIR, {recursive:true});
  const large = process.env.QA_DATA_DIR + '/large.bin';
  writeFileSync(large, '');
  truncateSync(large, 50*1024*1024);
  await input.setInputFiles(large);
  await page.getByRole('button',{name:'취소',exact:true}).click();
  await page.getByText('취소됨',{exact:true}).waitFor();
  // Choosing the same file again through the real picker must start a new calculation.
  const again = page.waitForEvent('filechooser');
  await page.getByText('파일 선택 (로컬 계산)').click();
  await (await again).setFiles(large);
  await page.getByRole('button',{name:'취소',exact:true}).waitFor();
  await page.getByRole('button',{name:'취소',exact:true}).click();
  await open('pdf-tools');
  await page.getByRole('button',{name:'PDF 페이지 추출'}).click();
  const pdf = await PDFDocument.create();pdf.addPage();pdf.addPage();
  await page.locator('input[type=file]').setInputFiles({name:'sample.pdf',mimeType:'application/pdf',buffer:Buffer.from(await pdf.save())});
  await page.getByText(/총 2페이지/).waitFor();
  await page.getByRole('button',{name:'선택 페이지 추출'}).click();
  await page.getByRole('button',{name:/Save extracted/}).waitFor();
  await open('game-roulette');
  await page.locator('input[placeholder*="항목"]').fill('QA');
  await page.locator('input[placeholder*="항목"]').press('Enter');
  await page.reload(); await page.getByText('QA',{exact:true}).last().waitFor();
  await page.getByRole('button',{name:'돌림판 돌리기'}).click();
  await page.getByText(/당첨:/).waitFor();
  await open('file-convert');
  const twoPages = await PDFDocument.create();twoPages.addPage([200,100]);twoPages.addPage([200,100]);
  await page.locator('input[type=file]').setInputFiles({name:'sample.pdf',mimeType:'application/pdf',buffer:Buffer.from(await twoPages.save())});
  await page.getByRole('button',{name:'변환',exact:true}).click();
  await page.getByText('sample-p2.png').waitFor();
  await page.getByRole('button',{name:'모두 ZIP으로 저장'}).waitFor();
  const zipDownload = page.waitForEvent('download');
  await page.getByRole('button',{name:'모두 ZIP으로 저장'}).click();
  assert.equal((await zipDownload).suggestedFilename(),'sample-png.zip');
  await page.getByRole('tab',{name:'이미지 형식·크기 변환'}).click();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
  await page.locator('input[type=file]').setInputFiles({name:'dot.png',mimeType:'image/png',buffer:png});
  await page.getByRole('button',{name:'변환',exact:true}).click();
  await page.getByText('dot.jpg').waitFor();
  await open('encoder');
  await page.getByRole('button',{name:'텍스트 → Hex'}).click();
  await page.locator('textarea').first().fill('Hi!');
  assert.equal(await page.getByLabel('결과').inputValue(),'48 69 21');
  await page.locator('textarea').first().fill('H4sIAAAAAAACCvNIzcnJBwCCidH3BQAAAA==');
  await page.getByRole('button',{name:'입력 형식 자동 감지'}).click();
  await page.getByLabel('출력 형식').selectOption('plain');
  assert.equal(await page.getByLabel('결과').inputValue(),'Hello');
  if (lanBase) {
    const insecure = await browser.newPage({viewport:{width:390,height:844},hasTouch:true});
    insecure.on('pageerror',e=>errors.push(e.message));
    await insecure.goto(lanBase+'#/tool/crypto-tool');
    assert.equal(await insecure.evaluate(() => window.isSecureContext), false);
    await insecure.locator('input[type=password]').fill('family key');
    await insecure.locator('textarea').first().fill('HTTP 암호화');
    await insecure.getByRole('button',{name:'AES 암호화'}).click();
    const out = insecure.locator('textarea[readonly]');
    await insecure.waitForFunction(() => document.querySelector('textarea[readonly]')?.value.startsWith('GT1.'), null, {timeout:60000});
    await insecure.locator('textarea').first().fill(await out.inputValue());
    await insecure.getByRole('button',{name:'AES 복호화'}).click();
    await insecure.waitForFunction(() => document.querySelector('textarea[readonly]')?.value === 'HTTP 암호화', null, {timeout:60000});
    await insecure.getByRole('button',{name:'HMAC / SHA 해시'}).click();
    await insecure.getByText('MD5',{exact:true}).waitFor();
    await insecure.goto(lanBase);
    await insecure.locator('h3',{hasText:'음성 문자 변환 (STT)'}).waitFor();
    assert.ok(await insecure.getByText('지금 사용 불가').count() > 0, 'HTTP page should mark HTTPS-only tools');
    await insecure.close();
  }
  await page.goto(base);await page.getByText('최근 사용한 도구').waitFor();
  await page.keyboard.press('Control+k');
  await page.locator('input[placeholder*=키워드]').waitFor();
  await page.keyboard.press('Escape');
  await page.unrouteAll({ behavior: 'wait' });
  await open('csv-json');
  const csv = page.locator('textarea').first();
  await csv.fill('이름,room\n거실,kitchen');
  await page.getByRole('button',{name:'언어 선택'}).click();
  await page.getByRole('option',{name:/English/}).click();
  await page.getByText('CSV / TSV input (paste from a spreadsheet)').waitFor();
  assert.equal(await csv.inputValue(), '이름,room\n거실,kitchen');
  await csv.fill('a,a\n1,2');
  await page.getByText('Column names must be unique.').waitFor();
  await page.reload();
  await page.getByRole('button',{name:'Select language'}).waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  const ids = [...readFileSync('src/App.tsx', 'utf8').matchAll(/'([a-z0-9-]+)': lazy\(/g)].map(match => match[1]);
  assert.ok(ids.length >= 51);
  const automaticLookups = [];
  page.on('request', req => {
    if (/\/api\/(ipinfo|rss|exchange-rates)(\?|$)|kakaocdn\.net\/mapjsapi/.test(req.url())) automaticLookups.push(new URL(req.url()).pathname);
  });
  for (const id of ids) {
    await open(id);
    await page.locator('main h1').last().waitFor();
    await page.getByText('Loading tool...', {exact:true}).waitFor({state:'hidden'});
    assert.equal(await page.getByText('This tool encountered an unexpected error.').count(), 0, id);
  }
  assert.deepEqual(automaticLookups, [], 'Opening tools must not trigger upstream lookups');
  console.log('PASS: opened ' + ids.length + ' tools in English');
  await open('ip-info');
  await page.getByText('Public IP details are cached', { exact: false }).waitFor();
  await page.route('**/api/ipinfo', route => route.fulfill({
    status: 429, headers: { 'Retry-After': '37' }, json: {}
  }));
  await page.getByRole('button', { name: 'Look up public IP' }).click();
  await page.getByRole('alert').getByText('Lookups are temporarily limited. Try again in 37 seconds.').waitFor();
  await open('unit-date-calc');
  await page.getByText('Everyday unit conversions').waitFor();
  await page.getByRole('button',{name:'Select language'}).click();
  await page.getByRole('option',{name:/한국어/}).click();
  await page.getByText('생활 단위 빠른 변환').waitFor();
  console.log('PASS: language switch, user input preservation, English CSV errors, persistence and switching back');
  assert.deepEqual(errors,[]);
  console.log('PASS: bundle budget, delayed preferences, mobile file hash/cancel/re-pick, PDF extraction, file converter (PDF→PNG, ZIP, PNG→JPG), encoder (hex, gzip detect), '
    + (lanBase ? 'HTTP crypto round trip and availability chips, ' : 'HTTP checks skipped (no LAN address), ') + 'reduced motion, recent tools, keyboard input');
} finally {
  await browser?.close();
  await new Promise(resolve=>http.close(resolve));
  if (lan) await new Promise(resolve=>lan.close(resolve));
}
