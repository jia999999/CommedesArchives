// Détection du code étiquette sur les 60 textes OCR réels d'AppSheet
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../src/admin.html', import.meta.url), 'utf8');
const src = html.match(/\/\/ LABEL-PARSER-START([\s\S]*?)\/\/ LABEL-PARSER-END/)[1];
const { labelParser, parseComposition } = new Function(src + '; return { labelParser, parseComposition };')();
const refs = JSON.parse(readFileSync(new URL('../src/refs-seed.json', import.meta.url), 'utf8'));
const P = labelParser(refs);
const rows = readFileSync(new URL('./fixtures-ocr.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);

test('le code est retrouvé sur la grande majorité des vraies étiquettes', () => {
  const withText = rows.filter((r) => r.ocr);
  const ok = withText.filter((r) => P.parse(r.ocr).code === r.code).length;
  assert.ok(ok >= 50, `${ok}/${withText.length} codes reconnus`);
});

test('erreurs OCR courantes corrigées', () => {
  assert.equal(P.findCode('@B-T031 / サイズ').code, 'GB-T031');   // @ lu à la place de G
  assert.equal(P.findCode('品番 / 10-T002 / 100%').code, '1O-T002'); // 0 lu à la place de O
  assert.equal(P.findCode('PT-K121-001').code, 'PT-K121');
  assert.equal(P.findCode('ＨＮ－Ｔ０４８').code, 'HN-T048');       // caractères pleine largeur
  assert.equal(P.findCode('JS-TO19').code, 'JS-T019');
  assert.equal(P.findCode('COMME des GARÇONS / 1 / COMME'), null);
  assert.equal(P.findAd('AD2010'), '2010');
  assert.equal(P.findAd('AC2006'), '2006');
  assert.equal(P.findAd('AD 2004'), '2004');
  assert.equal(P.findAd('AD201'), null);
});

test('déduction gamme / saison / type comme dans AppSheet', () => {
  assert.deepEqual(P.derive('YE-T006', '2001'), { gamme: 'JUNYA WATANABE COMME des GARÇONS', type: 'Tops', num: '006', saison: '2002 S/S' });
  assert.deepEqual(P.derive('HN-T048', '2004'), { gamme: 'COMME des GARÇONS HOMME', type: 'Tops', num: '048', saison: '2004 A/W' });
  assert.equal(P.derive('HN-T048', '').saison, undefined);
  assert.deepEqual(P.adChoices('HN-T048').map((r) => r.ad), ['2004', '2014', '2024', '2034']);
  // la saison retrouvée correspond à celle enregistrée dans AppSheet
  let same = 0, total = 0;
  for (const r of rows) {
    const d = P.derive(r.code, r.ad);
    if (d.saison) { total++; if (d.saison === r.saison) same++; }
  }
  assert.ok(same / total > 0.95, `${same}/${total}`);
});

test('composition lue sur les étiquettes (japonais / anglais → français)', () => {
  assert.equal(parseComposition('品質\n毛90%\nナイロン 10%'), 'Laine 90 %, Nylon 10 %');
  assert.equal(parseComposition('品質\n表地\n毛 100%\n裏地\nキュプラ 100%'), 'Laine 100 % · Doublure : Cupro 100 %');
  assert.equal(parseComposition('40% POLYESTER\n30%\nCOTTON\n30% ACRYLIC\nFABRIQUE AU JAPON\n40% POLYESTER\n30%\nCOTON'), 'Polyester 40 %, Coton 30 %, Acrylique 30 %');
  assert.equal(parseComposition('100%\n綿\nサイズ'), 'Coton 100 %');
  assert.equal(parseComposition('糖 100%'), 'Coton 100 %', '綿 mal lu par l\'OCR');
  assert.equal(parseComposition('この製品は毛羽立ちやすい'), '', '« 毛羽 » (bouloches) n\'est pas de la laine');
  assert.equal(parseComposition('表地 ポリエステル100%\n中わた ダウン90% フェザー10%\n牛革使用'), 'Polyester 100 % · Garnissage : Duvet 90 %, Plume 10 % · Cuir de vache');
  assert.equal(parseComposition(''), '');
  // sur les 60 vraies étiquettes
  const found = rows.filter((r) => parseComposition(r.ocr)).length;
  assert.ok(found >= 30, `${found} compositions trouvées`);
  const hn = rows.find((r) => r.code === 'HN-T048');
  assert.equal(parseComposition(hn.ocr), 'Laine 90 %, Nylon 10 %');
});
