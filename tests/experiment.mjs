import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { createHash } from "node:crypto";
import vm from "node:vm";
import { crc32 } from "node:zlib";
import {
  buildBigFiveTrials, decodeBigFivePage, loadBigFive, validateBigFiveDataset
} from "../questionnaires/bigfive/questionnaire.js";
import { scoreBigFive } from "../questionnaires/bigfive/scoring.js";
import { createBigFiveCsv } from "../questionnaires/bigfive/export.js";
import { buildGmsiTrials } from "../questionnaires/gmsi/questionnaire.js";
import { createGmsiCsv } from "../questionnaires/gmsi/export.js";
import { createExperimentCsv, createProceduralCsv, createConnectLinkCsv, isConnectParticipantId } from "../exports/study.js";
import { createResultsZip } from "../exports/zip.js";
import { musicRows as experimentRows, practiceRows } from "./study-fixtures.mjs";
import { parseEmotionVocabulary, mountGuidedEmotionInput, normalizeEmotion, emotionResponseText } from "../emotion/guided-emotion.js";
import { createEmotionDom } from "./emotion-dom.mjs";

const datasets = Object.fromEntries(await Promise.all(["en", "ko"].map(async language => [
  language, JSON.parse(await readFile(new URL(`../questionnaires/bigfive/data/${language}.json`, import.meta.url), "utf8"))
])));
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const listFolder = new URL("../data/sampling/additional-56-v1/lists/", import.meta.url);
const schedule = JSON.parse(await readFile(new URL("participant_lists.json", listFolder), "utf8"));
const byId = new Map(schedule.lists.map(list => [list.list_id, list]));
const initialOrder = ["condition_1","condition_2"].map(condition =>
  schedule.lists.filter(list => list.condition === condition).map(list => list.list_id));
const testBatch = {sampling_plan_version:schedule.sampling_plan_version, start_number:40,
  lists:initialOrder[0].flatMap((id,i) => [id,initialOrder[1][i]])};
const emotionVocabularies = Object.fromEntries(await Promise.all(["kor", "eng"].map(async language => [
  language, parseEmotionVocabulary(await readFile(new URL(`../emotion/${language === "kor" ? "korean" : "english"}_emotion_list.txt`, import.meta.url), "utf8"), language)
])));
const gmsiDatasets = Object.fromEntries(await Promise.all(["en", "ko"].map(async language => [
  language, JSON.parse(await readFile(new URL(`../questionnaires/gmsi/data/${language}.json`, import.meta.url), "utf8"))
])));
const sessionId = "TEST_BIGFIVE_ONLY";
const connectId = "00TestConnectAbC";
const metadata = {
  session_id: sessionId, experiment_version: "ccm_draft_13", condition: "condition_1",
  sessions_completed: 0, verification_skip_sessions: true, completed_at: "2026-10-11T00:00:00.000Z"
};

test("direct-file startup explains how to open HTTP even when module imports are blocked", () => {
  const guard = html.match(/<script id="local-preview-check">([\s\S]*?)<\/script>/)[1];
  for (const language of ["kor", "eng"]) for (const protocol of ["file:", "http:", "https:"]) {
    const document = {body:{innerHTML:""}};
    vm.runInNewContext(guard, {location:{protocol},document,surveyStartup:{language}});
    if (protocol === "file:") {
      assert(document.body.innerHTML.includes('href="http://127.0.0.1:8765/?participantId=TESTLOCAL"'));
      assert(document.body.innerHTML.includes("python -m http.server"));
      assert.equal(/[가-힣]/.test(document.body.innerHTML),language === "kor");
    } else {
      assert.equal(document.body.innerHTML, "");
    }
  }
});

function startupHarness(language, bodyReady = true, navigator = {userAgent:"Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}) {
  const listeners = new Map();
  const status = {textContent:""};
  const state = {bodyReady, removed:false};
  const document = {
    documentElement:{lang:"ko"}, body:{textContent:""},
    getElementById(id) {
      if (!state.bodyReady) return null;
      return id === "survey-startup-status" ? status : {remove(){state.removed=true;}};
    },
    addEventListener(name, handler){listeners.set(name,handler);}
  };
  const window = {
    addEventListener(name, handler){listeners.set(name,handler);},
    removeEventListener(name){listeners.delete(name);}
  };
  const source = html.match(/<script id="survey-startup-guard">([\s\S]*?)<\/script>/)[1]
    .replace(/const language = "(?:kor|eng)";/, `const language = "${language}";`);
  const context = {document,window,navigator,location:{protocol:"https:"}};
  vm.runInNewContext(source + "\nglobalThis.startup = surveyStartup;",context);
  return {startup:context.startup,status,state,listeners,document};
}

test("startup shows the exact loading text in both languages before deferred dependencies execute", () => {
  for (const language of ["kor","eng"]) {
    const {startup,status,document} = startupHarness(language);
    startup.render();
    assert.equal(status.textContent,language === "kor" ? "실험이 로딩중입니다" : "The experiment is being loaded");
    assert.equal(document.documentElement.lang,language === "kor" ? "ko" : "en");
  }
  for (const script of html.matchAll(/<script\b[^>]*\bsrc="[^"]+"[^>]*>/g)) assert.match(script[0],/\bdefer\b/);
  assert(html.indexOf('id="survey-startup-guard"') < html.indexOf('src="https://unpkg.com/'));
  assert.match(html, /media="print" onload="this.media='all'; surveyStartup.stylesLoaded\(\)"/);
});

test("computer screening accepts desktop browsers including touchscreen laptops", () => {
  for (const userAgent of [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    "Mozilla/5.0 (X11; Linux x86_64)",
    "Mozilla/5.0 (X11; CrOS x86_64 16093.0.0)"
  ]) {
    const maxTouchPoints = userAgent.includes("Macintosh") ? 0 : 10;
    assert.equal(startupHarness("eng", true, {userAgent, maxTouchPoints}).startup.computerAllowed, true, userAgent);
  }
});

test("blocked devices get a localized message and never initialize jsPsych or request a condition", async () => {
  const blockedDevices = [
    {userAgent:"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile Safari"},
    {userAgent:"Mozilla/5.0 (Linux; Android 15; Pixel) Mobile Safari"},
    {userAgent:"Mozilla/5.0 (Linux; Android 14; Tablet) Safari"},
    {userAgent:"Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)"},
    {userAgent:"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)", maxTouchPoints:5},
    {userAgent:"Mozilla/5.0 (X11; Linux x86_64)", userAgentData:{mobile:false, platform:"Android"}},
    {userAgent:"Mozilla/5.0 (X11; Linux x86_64)", userAgentData:{mobile:true}},
    {userAgent:"Unrecognized device"}
  ];
  for (const device of blockedDevices) for (const language of ["kor","eng"]) {
    const {startup, listeners, status} = startupHarness(language, true, device);
    listeners.get("DOMContentLoaded")();
    assert.match(status.textContent, language === "kor" ? /데스크톱 또는 노트북/ : /desktop or laptop/);
    const message = status.textContent;
    listeners.get("error")();
    assert.equal(status.textContent, message);
    const {app, state, context} = makeApp({language, startup, skip:false});
    context.fetch = assert.fail;
    await app.startExperiment();
    assert.equal(state.options, undefined);
    assert.equal(app.sessionId, undefined);
    assert.equal(state.runs, 0);
    assert.deepEqual(state.rows, []);
    assert.deepEqual(state.properties, {});
  }
});

test("backup URL redirects to the guarded survey and preserves query and fragment", async () => {
  const backup = await readFile(new URL("../index.editor-backup.html", import.meta.url), "utf8");
  const scripts = [...backup.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  const location = {search:"?study=pilot", hash:"#start", replace(url){this.target = url;}};
  vm.runInNewContext(scripts[0][1], {location});
  assert.equal(location.target, "index.html?study=pilot#start");
});

test("resource/module/initialization failures show a contactable startup error, including failures before body parsing", async () => {
  for (const language of ["kor","eng"]) for (const event of ["error","unhandledrejection"]) {
    const {startup,status,state,listeners} = startupHarness(language,false);
    listeners.get(event)({message:"PRIVATE_ERROR_DETAILS"});
    state.bodyReady = true;
    listeners.get("DOMContentLoaded")();
    assert.equal(startup.failed,true);
    assert(status.textContent.includes("ben701@kaist.ac.kr"));
    assert(!status.textContent.includes("PRIVATE_ERROR_DETAILS"));
    assert(!status.textContent.includes("로딩중") && !status.textContent.includes("being loaded"));
    await assert.rejects(startup.stylesReady,/SURVEY_STARTUP_FAILED/);
    assert.throws(()=>startup.complete(),/SURVEY_STARTUP_FAILED/);
  }
});

test("startup waits for stylesheet readiness and stops intercepting errors once the first trial starts", async () => {
  const {startup,status,state,listeners} = startupHarness("eng");
  let ready=false;
  startup.stylesReady.then(()=>{ready=true;});
  await Promise.resolve();
  assert.equal(ready,false);
  startup.stylesLoaded();
  await startup.stylesReady;
  assert.equal(ready,true);
  startup.complete();
  assert.equal(state.removed,true);
  assert.equal(listeners.has("error"),false);
  assert.equal(listeners.has("unhandledrejection"),false);
  startup.fail("TEST_LATE_FAILURE");
  assert.equal(startup.failed,false);
  assert(!status.textContent.includes("TEST_LATE_FAILURE"));
});

// Independent ZIP reader: validate the directory, each payload, and CRCs using Node's zlib.
async function readResultsZip(blob) {
  const bytes = Buffer.from(await blob.arrayBuffer());
  const footer = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(footer),0x06054b50);
  const count = bytes.readUInt16LE(footer + 10);
  let position = bytes.readUInt32LE(footer + 16);
  assert.equal(position + bytes.readUInt32LE(footer + 12),footer);
  const files = [];
  for (let index=0;index<count;index++) {
    assert.equal(bytes.readUInt32LE(position),0x02014b50);
    assert.equal(bytes.readUInt16LE(position+10),0);
    assert.equal(bytes.readUInt16LE(position+8),0x0800);
    const length = bytes.readUInt32LE(position+24);
    const nameLength = bytes.readUInt16LE(position+28);
    const filename = bytes.subarray(position+46,position+46+nameLength).toString("utf8");
    const local = bytes.readUInt32LE(position+42);
    assert.equal(bytes.readUInt32LE(local),0x04034b50);
    const start = local+30+bytes.readUInt16LE(local+26)+bytes.readUInt16LE(local+28);
    const payload = bytes.subarray(start,start+length);
    assert.equal(bytes.subarray(local+30,local+30+nameLength).toString("utf8"),filename);
    assert.equal(bytes.readUInt32LE(local+22),length);
    assert.equal(bytes.readUInt32LE(local+14),crc32(payload));
    assert.equal(bytes.readUInt32LE(position+16),crc32(payload));
    files.push({filename,data:payload.toString("utf8")});
    position += 46+nameLength+bytes.readUInt16LE(position+30)+bytes.readUInt16LE(position+32);
  }
  assert.equal(position,footer);
  return files;
}

test("ZIP preserves exact Unicode/CSV/JSON bytes and rejects invalid or duplicate filenames", async () => {
  const files = [
    {filename:"TEST_results.csv",data:'"감정","quote""comma,\r\nline"\r\n'},
    {filename:"TEST_raw.json",data:JSON.stringify({raw:"한글 🎵",number:"01012345678"})},
    {filename:"TEST_empty.csv",data:""}
  ];
  const before = structuredClone(files);
  const zip = createResultsZip(files);
  assert.equal(zip.type,"application/zip");
  assert.deepEqual(await readResultsZip(zip),files);
  assert.deepEqual(files,before);
  for (const invalid of [[],[{filename:"../escape.csv",data:"x"}],[files[0],files[0]],[{filename:"TEST.csv",data:null}]]) {
    assert.throws(()=>createResultsZip(invalid),/RESULTS_ZIP_/);
  }
});

function completedPages(dataset, condition = "condition_1", raw = index => index % 5) {
  return buildBigFiveTrials({ dataset, plugin: function SurveyLikert() {}, condition }).map((trial, index) => {
    const row = {
      ...structuredClone(trial.data), session_id: sessionId, trial_type: "survey-likert",
      response: Object.fromEntries(trial.questions.map((question, offset) => [question.name, raw(index * 10 + offset)])),
      rt: 1000 + index, time_elapsed: 2000 + index, question_order: Array.from({length:10}, (_, i) => i)
    };
    trial.on_finish(row);
    return row;
  });
}

// Independent CSV parser, including quoted JSON, Unicode, commas, quotes/newlines.
function parseCsv(text) {
  const result = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); result.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  assert.equal(quoted, false);
  if (row.length || cell) { row.push(cell); result.push(row); }
  return result;
}

test("both languages retain the exact pinned source items/choices", () => {
  // Fingerprints computed from the fetched upstream objects, before local writing.
  const hashes = {
    en: "218f968a2562d571b7d3138a787fa5687f94026b6ba618ad3c48091e3cb61382",
    ko: "a72f8906f6f4a3eb70b1866823a725e681321d810a6b4bb3406412137fd3dceb"
  };
  for (const [language, dataset] of Object.entries(datasets)) {
    assert.equal(validateBigFiveDataset(dataset, language), dataset);
    assert.equal(createHash("sha256").update(JSON.stringify({items:dataset.items, choices:dataset.choices})).digest("hex"), hashes[language]);
  }
  assert.deepEqual(datasets.en.items.map(({id,keyed,domain,facet}) => ({id,keyed,domain,facet})),
    datasets.ko.items.map(({id,keyed,domain,facet}) => ({id,keyed,domain,facet})));
  const bad = structuredClone(datasets.ko);
  bad.items[1].id = bad.items[0].id;
  assert.throws(() => validateBigFiveDataset(bad, "ko"), /BIGFIVE_ITEM_INVALID/);
  assert.throws(() => validateBigFiveDataset(datasets.en, "ko"), /BIGFIVE_DATASET_INVALID/);
});

test("language loader has no translation/data fallback", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  try {
    globalThis.fetch = async url => {
      urls.push(String(url));
      return {ok:true, json:async () => structuredClone(String(url).endsWith("/ko.json") ? datasets.ko : datasets.en)};
    };
    assert.equal((await loadBigFive("eng")).language, "en");
    assert.equal((await loadBigFive("kor")).language, "ko");
    assert.equal(urls.length, 2);
    await assert.rejects(loadBigFive("unknown"), /BIGFIVE_LANGUAGE_INVALID/);
    await assert.rejects(loadBigFive("__proto__"), /BIGFIVE_LANGUAGE_INVALID/);
    globalThis.fetch = async () => ({ok:false});
    await assert.rejects(loadBigFive("kor"), /BIGFIVE_DATASET_HTTP_ERROR/);
    globalThis.fetch = async () => ({ok:true, json:async () => datasets.en});
    await assert.rejects(loadBigFive("kor"), /BIGFIVE_DATASET_INVALID/);
  } finally { globalThis.fetch = originalFetch; }
});

test("120 required items, fixed order, no defaults, raw answers retained in both languages", () => {
  for (const dataset of Object.values(datasets)) {
    const trials = buildBigFiveTrials({dataset,plugin:function SurveyLikert(){},condition:"condition_2"});
    assert.equal(trials.length, 12);
    assert.deepEqual(trials.flatMap(t => t.questions.map(q => q.name)), dataset.items.map(i => i.id));
    for (const trial of trials) {
      assert.equal(trial.randomize_question_order, false);
      assert.equal(trial.questions.length, 10);
      for (const question of trial.questions) {
        assert.equal(question.required, true);
        assert.equal(question.default_response, null);
        assert.deepEqual(question.labels, dataset.choices.plus.map(c => c.text));
      }
    }
    const rows = completedPages(dataset, "condition_2");
    const answers = rows.flatMap(r => r.bigfive_answers);
    assert.equal(answers.length, 120);
    for (let i = 0; i < 120; i++) {
      const answer = answers[i];
      assert.equal(rows[Math.floor(i / 10)].response[answer.id], i % 5);
      assert.equal(answer.response_1_to_5, i % 5 + 1);
      assert.equal(answer.score, dataset.items[i].keyed === "plus" ? i % 5 + 1 : 5 - i % 5);
      assert.equal(answer.response_text, dataset.choices.plus[i % 5].text);
    }
    assert.equal(rows.slice(0, -1).some(row => "bigfive_result" in row), false);
    assert.deepEqual(rows.at(-1).bigfive_result, scoreBigFive(answers));
  }
  const firstResponse = Object.fromEntries(datasets.en.items.slice(0,10).map(item => [item.id, 0]));
  assert.throws(() => decodeBigFivePage(datasets.en, 1, {...firstResponse, [datasets.en.items[0].id]:null}), /RESPONSE_INVALID/);
  assert.throws(() => decodeBigFivePage(datasets.en, 1, {}), /RESPONSE_INCOMPLETE/);
  assert.throws(() => decodeBigFivePage(datasets.en, 1, {...firstResponse, extra:0}), /RESPONSE_INCOMPLETE/);
});

test("source reverse keys and pinned scoring thresholds produce expected factor/facet totals", () => {
  // Source has plus counts N=17,E=18,O=12,A=7,C=11, out of 24 each.
  const expectedAtFirstChoice = {N:52, E:48, O:72, A:92, C:76};
  for (const raw of [0, 4]) {
    const result = completedPages(datasets.en, "condition_1", () => raw).at(-1).bigfive_result;
    for (const domain of ["N","E","O","A","C"]) {
      assert.equal(result[domain].score, raw === 0 ? expectedAtFirstChoice[domain] : 144 - expectedAtFirstChoice[domain]);
      assert.equal(result[domain].count, 24);
      assert.equal(Object.keys(result[domain].facet).length, 6);
      for (const facet of Object.values(result[domain].facet)) assert.equal(facet.count, 4);
    }
  }
  const answers = completedPages(datasets.en).flatMap(row => row.bigfive_answers);
  for (const [score, classification] of [[2,"low"],[3,"neutral"],[4,"high"]]) {
    const result = scoreBigFive(answers.map(answer => ({...answer, score})));
    for (const domain of Object.values(result)) {
      assert.equal(domain.score, score * 24);
      assert.equal(domain.result, classification);
      for (const facet of Object.values(domain.facet)) {
        assert.equal(facet.score, score * 4);
        assert.equal(facet.result, classification);
      }
    }
  }
  assert.throws(() => scoreBigFive(answers.slice(1)), /INCOMPLETE/);
  assert.throws(() => scoreBigFive([answers[1], ...answers.slice(1)]), /INVALID/);
});

test("separate CSV joins by session_id and round-trips every raw/derived response and result", () => {
  for (const dataset of Object.values(datasets)) {
    const pages = completedPages(dataset);
    const original = structuredClone(pages);
    const parsed = parseCsv(createBigFiveCsv(pages, dataset, metadata));
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].length, parsed[1].length);
    assert.equal(new Set(parsed[0]).size, parsed[0].length);
    const record = Object.fromEntries(parsed[0].map((header, index) => [header, parsed[1][index]]));
    assert.equal(record.session_id, sessionId);
    assert.equal(record.trial_type, "survey-likert");
    const answers = pages.flatMap(row => row.bigfive_answers);
    assert.deepEqual(JSON.parse(record.item_responses), answers);
    assert.deepEqual(JSON.parse(record.page_responses).map(p => p.response), pages.map(p => p.response));
    for (const answer of answers) {
      for (const key of ["response_index", "response_1_to_5", "score"]) {
        assert.equal(Number(record[`item_${answer.id}_${key}`]), answer[key]);
      }
    }
    for (const [name, domain] of Object.entries(pages.at(-1).bigfive_result)) {
      for (const field of ["score","count","result"]) {
        assert.equal(record[`${name}_${field}`], String(domain[field]));
        for (let facet = 1; facet <= 6; facet++) assert.equal(record[`${name}${facet}_${field}`], String(domain.facet[facet][field]));
      }
    }
    assert.deepEqual(pages, original);
    assert.throws(() => createBigFiveCsv(pages.slice(1), dataset, metadata), /INCOMPLETE/);
    const bad = structuredClone(pages);
    bad[0].response[dataset.items[0].id] = 4;
    assert.throws(() => createBigFiveCsv(bad, dataset, metadata), /MISMATCH/);
    const badResult = structuredClone(pages);
    badResult.at(-1).bigfive_result.N.score++;
    assert.throws(() => createBigFiveCsv(badResult, dataset, metadata), /RESULT_INVALID/);
  }
});

// Minimal jsPsych/DOM boundary for timeline and persistence control-flow checks.
// Network calls are always intercepted; no test can send production data.
class DataCollection {
  constructor(rows) { this.rows = rows; }
  values() { return this.rows; }
  readOnly() { return new DataCollection(structuredClone(this.rows)); }
  filterCustom(predicate) { return new DataCollection(this.rows.filter(predicate)); }
  addToAll(fields) { for (const row of this.rows) Object.assign(row, fields); }
  csv() {
    const headers = [...new Set(this.rows.flatMap(row => Object.keys(row)))];
    const cell = value => '"' + (value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value)).replace(/"/g, '""') + '"';
    return headers.map(cell).join(",") + "\r\n" + this.rows.map(row => headers.map(h => cell(row[h])).join(",")).join("\r\n") + "\r\n";
  }
}
function makeApp({language="kor", condition=0, skip=true, upload, archive=createResultsZip, startup,
  search = "?participantId=%300TestConnectAbC", poolSize, metadataCsv,
  batch=testBatch, lists=schedule, number=40+condition, storage=new Map(),
  loadEmotions=async language => emotionVocabularies[language], loadEmotionStyles=async () => {},
  getAudioPlayer=async () => {throw new Error("TEST_UNEXPECTED_AUDIO_REQUEST");},
  load=async language => structuredClone(datasets[language === "eng" ? "en" : "ko"]),
  loadMusic=async language => structuredClone(gmsiDatasets[language === "eng" ? "en" : "ko"])} = {}) {
  const nodes = Object.fromEntries(["save-status","save-reference","save-retry","save-download","save-recovery-help","save-completion","save-completion-link"].map(id => [id, {
    textContent:"", hidden:true, disabled:false, listeners:{}, addEventListener(name, handler){this.listeners[name]=handler;}
  }]));
  const display = {innerHTML:"", textContent:"", dataset:{}, querySelector(selector){assert(selector.slice(1) in nodes);return nodes[selector.slice(1)];}};
  const state = {rows:[], properties:{}, requests:[], timers:new Map(), nextTimer:0, display, nodes, metadataRequests:0, samplingRequests:[], runs:0, now:0, archives:[], revokedUrls:[], emotionLanguages:[], emotionStyleRequests:0};
  const jsPsych = {
    randomization: {randomID:() => sessionId, sampleWithoutReplacement:assert.fail, shuffle:assert.fail},
    data: {addProperties(fields){Object.assign(state.properties,fields);for (const row of state.rows) Object.assign(row,fields);}, get:() => new DataCollection(state.rows)},
    getDisplayElement:() => state.display, run:timeline => {state.timeline=timeline;state.runs++;},
    pluginAPI:{getAudioPlayer,audioContext() {}},
    timelineVariable:name => ({timelineVariable:name}),
    evaluateTimelineVariable:name => {assert.equal(name,"audioFile");return state.currentAudioFile;},
    abortExperiment:message => {state.aborted=message;}
  };
  const context = {
    initJsPsych:options => {state.options=options;return jsPsych;},
    loadBigFive:load, buildBigFiveTrials, createBigFiveCsv,
    loadGmsi:loadMusic, buildGmsiTrials, createGmsiCsv,
    createExperimentCsv, createProceduralCsv, createConnectLinkCsv, isConnectParticipantId,
    performance:{now:()=>state.now},
    createResultsZip:archive,
    loadEmotionVocabulary:language => {state.emotionLanguages.push(language);return loadEmotions(language);},
    loadGuidedEmotionStyles:document => {state.emotionStyleRequests++;return loadEmotionStyles(document);},
    mountGuidedEmotionInput, normalizeEmotion, emotionResponseText,
    URL:{createObjectURL(blob){state.archives.push(blob);return `blob:TEST_${state.archives.length}`;},revokeObjectURL(url){state.revokedUrls.push(url);}},
    surveyStartup:startup ?? {language,computerAllowed:true,failed:false,stylesReady:Promise.resolve(),complete(){},fail(id){context.document.body.textContent="STARTUP_FAILED " + id;}},
    AbortController, TextEncoder, URLSearchParams, Date,
    location:{protocol:"https:",hostname:"survey.test",search}, document:{body:{}}, console, crypto,
    sessionStorage:{getItem:key=>storage.get(key) ?? null, setItem:(key,value)=>storage.set(key,value)},
    setTimeout:(callback, delay) => {const id=++state.nextTimer;state.timers.set(id,{callback,delay});return id;},
    clearTimeout:id => state.timers.delete(id),
    fetch:async (url, options) => {
      if (url === "audio/Cowen_metadata.csv") {
        state.metadataRequests++;
        return {ok:true,text:async () => metadataCsv === undefined
          ? "stimulus_id,work_id\n" + Array.from({length:poolSize === undefined ? 600 : poolSize},(_, i) => `${String(i+1).padStart(4,"0")},WORK_${i+1}`).join("\n")
          : metadataCsv};
      }
      if (url.startsWith("data/sampling/additional-56-v1/lists/")) {
        assert.equal(options.cache,"no-store");
        const files = {"participant_lists.json":lists,"batch.json":batch};
        assert(Object.hasOwn(files,url.split("/").at(-1)));
        return {ok:true,text:async()=>JSON.stringify(files[url.split("/").at(-1)])};
      }
      if (url === "https://pipe.jspsych.org/api/condition/") {
        state.samplingRequests.push(url);
        return {status:200,json:async () => ({condition:number})};
      }
      assert.equal(url, "https://pipe.jspsych.org/api/data/");
      state.requests.push({body:options.body, parsed:JSON.parse(options.body)});
      assert.equal(options.credentials,"omit");
      return upload ? upload(state.requests.length, options) : {status:201,json:async () => ({message:"Success"})};
    }
  };
  for (const name of [...html.matchAll(/\bjsPsych[A-Z]\w+/g)].map(match => match[0])) context[name] = function Plugin() {};
  let source = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1]
    .replace(/^  import .*;\r?\n/gm, "")
    .replace("  startExperiment();", "");
  source += `\nglobalThis.app = {startExperiment,finishSurveyAndSave,uploadCompletedSession,experimentConfig,dataSavingConfig,parseStimulusMetadata,buildParticipantQuestionnaires,buildConsentAndEligibility,buildIntroductionAndPractice,buildCondition1Trials,buildCondition2Trials,getCompleted:()=>completedSessions,get sessionId(){return sessionId;}};`;
  vm.runInNewContext(source,context,{filename:"index.html"});
  const app = context.app;
  state.currentAudioFile = "audio/0020.mp3";
  app.experimentConfig.skipSessionsForVerification = skip;
  app.experimentConfig.verificationCondition = condition === 0 ? "condition_1" : "condition_2";
  if (poolSize !== undefined) app.experimentConfig.stimulusPoolSize = poolSize;
  return {app,state,context};
}
async function flush() { await new Promise(resolve => setImmediate(resolve)); }

test("unusable Connect launch IDs block startup before initialization or any network request", async () => {
  for (const language of ["eng","kor"]) {
    for (const search of ["", "?participantid=abc", "?participantId=", "?participantId=%20", "?participantId=ABC%0A",
      "?participantId=%3DABC", "?participantId=ABC&participantId=ABC", "?participantId=ABC&participantId=DEF"]) {
      const {startup,status,listeners} = startupHarness(language);
      const {app,state,context} = makeApp({language,skip:false,startup,search});
      context.fetch = assert.fail;
      await app.startExperiment();
      listeners.get("error")();
      assert.equal(startup.failed,true);
      assert.equal(state.options,undefined);
      assert.equal(app.sessionId,undefined);
      assert.match(status.textContent,language === "eng" ? /reopen the survey from your CloudResearch Connect/ : /프로젝트 링크에서 설문을 다시/);
    }
  }
});

test("emotion resources load once only for listening Condition 1 in the selected language", async () => {
  for (const language of ["kor", "eng"]) for (const condition of [0, 1]) for (const skip of [false, true]) {
    const {app, state} = makeApp({language, condition, skip});
    await app.startExperiment();
    const expected = condition === 0 && !skip;
    assert.deepEqual(state.emotionLanguages, expected ? [language] : []);
    assert.equal(state.emotionStyleRequests, Number(expected));
  }
  for (const failure of ["list", "styles"]) {
    const {app, state, context} = makeApp({skip: false,
      ...(failure === "list" ? {loadEmotions: async () => {throw new Error("TEST_EMOTION_LIST");}}
        : {loadEmotionStyles: async () => {throw new Error("TEST_EMOTION_STYLES");}})
    });
    await assert.rejects(app.startExperiment(), /TEST_EMOTION_/);
    assert.equal(state.runs, 0);
    assert.equal(state.requests.length, 0);
    assert(context.document.body.textContent.includes("STARTUP_FAILED"));
    assert.equal(state.emotionLanguages.length, 1);
  }
});

test("actual practice/main responses accept unlisted input and retain expressions, events and shortcuts", async () => {
  for (const language of ["kor", "eng"]) for (const phase of ["practice", "main"]) {
    const {app, state, context} = makeApp({language, skip: false});
    await app.startExperiment();
    const dom = createEmotionDom();
    state.display = dom.display;
    context.document.createElement = dom.document.createElement;
    context.navigator = {platform: "Win32"};
    const [listening, response] = app.buildCondition1Trials({audioFiles: ["audio/0020.mp3"], phase})[1].timeline;
    const [first, second] = language === "kor" ? ["가라앉은 기분", "중립"] : ["pride in family", "neutral"];
    const custom = language === "kor" ? '차분하지만 "낯선" 느낌' : 'Curiously calm, with "mixed" feelings';
    assert.equal(emotionVocabularies[language].resolve(custom), undefined);
    const fill = value => {dom.input.value = value; dom.input.fire("input");};
    const enter = options => dom.input.fire("keydown", {key: "Enter", ...options});
    const button = dom.node(".jspsych-btn");
    let completed = 0;
    button.addEventListener("click", () => completed++);
    state.now = 10000;
    listening.on_finish({});
    response.on_start(); response.on_load();
    fill(" \t "); enter();
    assert(button.disabled);
    assert.equal(dom.node("#emotion-keyword-tags").children.length, 0);
    state.now = 10500;
    fill(`  ${custom}  `); enter();
    assert(!button.disabled);
    assert.equal(dom.node("#emotion-keyword-message").textContent, "");
    assert.equal(dom.node("#emotion-keyword-tags").children[0].children[0].textContent, custom);
    fill(language === "eng" ? custom.toUpperCase() : custom); enter();
    assert(dom.node("#emotion-keyword-message").textContent);
    assert.equal(dom.node("#emotion-keyword-tags").children.length, 1);
    fill(language === "kor" ? "은기" : "PRIDEINFAM");
    dom.input.fire("keydown", {key: "ArrowDown"});
    state.now = 11000;
    enter();
    assert.equal(dom.input.value, "");
    state.now = 12000;
    fill(language === "kor" ? second : second.toUpperCase()); enter();
    fill(second); enter();
    assert(dom.node("#emotion-keyword-message").textContent);
    assert.equal(dom.node("#emotion-keyword-tags").children.length, 3);
    state.now = 12500;
    dom.node("#emotion-keyword-tags").children[1].children[1].click();
    fill("bad pending input"); enter({ctrlKey: true});
    assert.equal(completed, 0);
    fill("");
    dom.input.fire("compositionstart"); enter({ctrlKey: true});
    assert(button.disabled);
    assert.equal(completed, 0);
    dom.input.fire("compositionend");
    assert(!button.disabled);
    enter({ctrlKey: true});
    assert.equal(completed, 1);
    const data = {};
    response.on_finish(data);
    assert.deepEqual(JSON.parse(JSON.stringify(data)), {
      emotion_keywords: [custom, second], keyword_count: 2,
      keyword_events: [
        {action: "add", keyword: custom, rt: 500},
        {action: "add", keyword: first, rt: 1000},
        {action: "add", keyword: second, rt: 2000},
        {action: "remove", keyword: first, rt: 2500}
      ]
    });
    assert(dom.node("#emotion-suggestions").hidden);
    assert.equal(dom.input.listeners.get("keydown").length, 0);
  }
});

function loadReplayResponse(app, state, context, condition, phase, index = 0) {
  const files = ["audio/0020.mp3", "audio/0040.mp3"];
  const trials = (condition === 0 ? app.buildCondition1Trials : app.buildCondition2Trials)({audioFiles:files,phase});
  const [listening,emotion,familiarity] = condition === 0 ? trials[1].timeline : trials.slice(1 + index * 3,4 + index * 3);
  const dom = createEmotionDom();
  state.display = dom.display;
  state.currentAudioFile = files[index];
  context.document.createElement = dom.document.createElement;
  context.navigator = {platform:"Win32"};
  listening.on_finish({});
  emotion.on_start?.();
  emotion.on_load();
  if (condition === 0) {
    dom.input.value = "neutral";
    dom.input.fire("input");
    dom.input.fire("keydown",{key:"Enter"});
  }
  const replayParent = condition === 0 ? dom.display : dom.node("#jspsych-survey-likert-preamble");
  const actions = replayParent.children.find(node=>node.className === "emotion-response-actions");
  assert(actions);
  if (condition === 0) {
    assert.equal(actions.children[0].selector,"#jspsych-html-button-response-btngroup");
  } else {
    assert.equal(actions.id,"dimensional-replay-actions");
    assert.equal(replayParent.children.at(-1),actions);
    assert.equal(dom.node("#jspsych-survey-likert-next").parentElement,dom.display);
  }
  const [button,error] = actions.children.slice(condition === 0 ? 1 : 0);
  assert.equal(button.type,"button");
  assert.equal(button.textContent,context.surveyStartup.language === "eng" ? "Listen Again" : "다시 듣기");
  assert.equal(error.hidden,true);
  return {dom,emotion,familiarity,button,error};
}

test("predictability follows certainty with exact bilingual text, required choices and preserved raw scores", async () => {
  const order = ["pleasantness", "stimulation", "dominance", "focus", "certainty",
    "predictability", "obstruction", "safety", "group_identity", "person_commitment"];
  const text = {
    eng: {prompt:"...Predictable?", low:"more unpredictable", high:"more predictable", neutral:"neutral"},
    kor: {prompt:"다음에 어떻게 흘러갈 지 예측할 수 있다<br>...Predictable?",
      low:"전혀 예측할 수 없다<br>more unpredictable", high:"매우 예측하기 쉽다<br>more predictable", neutral:"중립"}
  };
  for (const language of ["eng", "kor"]) for (const phase of ["practice", "main"]) {
    const {app,state,context} = makeApp({condition:1,language,skip:false});
    await app.startExperiment();
    for (let raw = 0; raw <= 8; raw++) {
      const {emotion} = loadReplayResponse(app,state,context,1,phase);
      assert.deepEqual(Array.from(emotion.questions, question => question.name), order);
      assert.equal(emotion.randomize_question_order,false);
      assert(emotion.questions.every(question => question.required && question.default_response === null));
      const question = emotion.questions[5];
      const expected = text[language];
      assert.equal(question.prompt,expected.prompt);
      assert.deepEqual(Array.from(question.labels), [
        `1<br><span class="dimensional-anchor">${expected.low}</span>`, "2", "3", "4",
        `5<br><span class="dimensional-anchor">${expected.neutral}</span>`, "6", "7", "8",
        `9<br><span class="dimensional-anchor">${expected.high}</span>`
      ]);
      assert.deepEqual(Array.from(emotion.data.rating_schema, item => item.id),order);
      assert.deepEqual(JSON.parse(JSON.stringify(emotion.data.rating_schema[5])), {
        id:"predictability", prompt:expected.prompt,
        labels:[`1<br>${expected.low}`, "2", "3", "4", `5<br>${expected.neutral}`, "6", "7", "8", `9<br>${expected.high}`]
      });
      assert.equal(emotion.data.rating_scheme_version,"dimensions_draft_04");
      const data = {response:Object.fromEntries(order.map(id => [id,id === "predictability" ? raw : 4]))};
      const original = structuredClone(data.response);
      emotion.on_finish(data);
      assert.deepEqual(data.response,original);
      assert.equal(data.response.predictability,raw);
      assert.equal(data.rating_predictability,raw + 1);
    }
  }
});

test("replay waits 200 ms, plays the current clip once, resets per trial and preserves responses and timing", async () => {
  for (const condition of [0,1]) for (const phase of ["main","practice"]) {
    const requests = [];
    let plays = 0, stops = 0;
    const player = {play(){plays++;},stop(){stops++;},addEventListener(){},removeEventListener(){}};
    const {app,state,context} = makeApp({condition,language:"eng",skip:false,
      getAudioPlayer:async file=>{requests.push(file);return player;}});
    await app.startExperiment();
    for (let index=0;index<2;index++) {
      state.now = 10000 + index * 20000;
      const {dom,emotion,familiarity,button} = loadReplayResponse(app,state,context,condition,phase,index);
      button.click();
      assert.equal(button.disabled,true);
      assert.equal(plays,index);
      assert.equal(requests.length,index);
      button.fire("click"); // The guard also rejects duplicate events during the delay.
      assert.equal(state.timers.size,1);
      const [id,timer] = [...state.timers][0];
      assert.equal(timer.delay,200);
      state.timers.delete(id);
      state.now += 200;
      await timer.callback();
      assert.deepEqual(requests,["audio/0020.mp3","audio/0040.mp3"].slice(0,index+1));
      assert.equal(plays,index+1);
      button.fire("click");
      assert.equal(state.timers.size,0);
      assert.equal(button.disabled,true);
      const response = {response:{pleasantness:4}};
      emotion.on_finish(response);
      assert.equal(stops,index+1);
      if (condition === 0) assert.deepEqual(Array.from(response.emotion_keywords),["neutral"]);
      else assert.equal(response.rating_pleasantness,5);
      assert(!Object.keys(response).some(key=>key.includes("replay")));
      const familiarityDom = createEmotionDom();
      state.display = familiarityDom.display;
      familiarity.on_load();
      assert(!state.display.children.some(node=>node.className === "emotion-response-actions"));
      state.now += 5500;
      const familiarityRow = {response:{familiarity:4}};
      familiarity.on_finish(familiarityRow);
      assert.equal(familiarityRow.response_time_seconds,5.7);
      assert.equal(familiarityRow.familiarity_rating_1_to_9,5);
      if (condition === 0) assert.equal(dom.input.listeners.get("keydown").length,0);
    }
  }
});

test("submitting cancels replay during the delay or while the player is resolving", async () => {
  for (const condition of [0,1]) for (const pendingLoad of [false,true]) {
    let resolvePlayer, plays = 0, stops = 0, requests = 0;
    const player = {play(){plays++;},stop(){stops++;},addEventListener(){},removeEventListener(){}};
    const {app,state,context} = makeApp({condition,language:"eng",skip:false,
      getAudioPlayer:()=>{requests++;return new Promise(resolve=>{resolvePlayer=resolve;});}});
    await app.startExperiment();
    const {emotion,button} = loadReplayResponse(app,state,context,condition,"main");
    button.click();
    let pending;
    if (pendingLoad) {
      const [id,timer] = [...state.timers][0];
      state.timers.delete(id);
      pending = timer.callback();
    }
    emotion.on_finish({response:{pleasantness:4}});
    assert.equal(state.timers.size,0);
    if (pendingLoad) {resolvePlayer(player);await pending;}
    assert.equal(requests,Number(pendingLoad));
    assert.equal(plays,0);
    assert.equal(stops,0);
  }
});

test("replay loading, playback and media errors are visible and never permit another replay", async () => {
  for (const condition of [0,1]) for (const failure of ["load","play","media"]) {
    const listeners = new Map();
    const player = {play(){if (failure === "play") throw new Error("TEST_PLAY_FAILED");},stop(){},
      addEventListener(name,handler){listeners.set(name,handler);},removeEventListener(name){listeners.delete(name);}};
    const {app,state,context} = makeApp({condition,language:"eng",skip:false,
      getAudioPlayer:async ()=>{if (failure === "load") throw new Error("TEST_LOAD_FAILED");return player;}});
    await app.startExperiment();
    const {emotion,button,error} = loadReplayResponse(app,state,context,condition,"main");
    button.click();
    const [id,timer] = [...state.timers][0];
    state.timers.delete(id);
    await timer.callback();
    if (failure === "media") listeners.get("error")();
    assert.equal(error.hidden,false);
    assert.match(error.textContent,/could not be replayed/);
    assert(button.disabled);
    button.fire("click");
    assert.equal(state.timers.size,0);
    emotion.on_finish({response:{pleasantness:4}});
    assert.equal(listeners.size,0);
  }
});

function getMainSession(state) {
  const sessions = state.timeline.filter(trial => trial.data?.session_number !== undefined);
  assert.equal(sessions.length,1);
  return sessions[0];
}

function finishRows(state, language="kor", condition="condition_1") {
  const musicRows = buildGmsiTrials({
    dataset: gmsiDatasets[language === "eng" ? "en" : "ko"], plugin:function SurveyLikert(){}, condition
  }).map((trial, page) => {
    const row = {
      ...state.properties, ...structuredClone(trial.data), trial_type:"survey-likert",
      response:Object.fromEntries(trial.questions.map((question, index) => [question.name, (page * 12 + index) % 7])),
      note:'한글, "quoted"\nsecond line'
    };
    trial.on_finish(row);
    return row;
  });
  state.rows = [
    {...state.properties, task:"consent",consented:true,response:{consent_decision:"agree"},trial_type:"survey-html-form"},
    {...state.properties, task:"eligibility",response:{
      eligibility_1:"yes",eligibility_2:"no",eligibility_3:"no",eligibility_4:"no"
    },trial_type:"survey-html-form"},
    {...state.properties, task:"demographics",trial_type:"survey-html-form",response:{age:"23",gender:"male",education:"bachelor"}},
    ...(state.properties.verification_skip_sessions ? [] : practiceRows(state.properties)),
    ...experimentRows(state.properties,state.properties.sessions_completed),
    ...musicRows,
    ...completedPages(datasets[language === "eng" ? "en" : "ko"], condition).map(row => ({...state.properties,...row})),
    {...state.properties, task:"debrief",trial_type:"html-button-response",debrief_acknowledged:true,time_elapsed:1800000}
  ];
}

test("pilot eligibility form and procedural export use the same four questions in both conditions", async () => {
  for (const condition of [0,1]) {
    const {app,state} = makeApp({condition});
    await app.startExperiment();
    const eligibility = state.timeline.find(trial => trial.data?.task === "eligibility");
    const fields = [...new Set(Array.from(eligibility.html.matchAll(/name="(eligibility_\d+)"/g), match => match[1]))];
    assert.deepEqual(fields,["eligibility_1","eligibility_2","eligibility_3","eligibility_4"]);
    finishRows(state,"kor",state.properties.condition);
    const parsed = parseCsv(createProceduralCsv(state.rows,{...metadata,condition:state.properties.condition}));
    assert.deepEqual(parsed[0].filter(field => field.startsWith("eligibility_")),fields);
  }
});

test("both conditions go from one main session directly to Gold-MSI and Big Five, or skip listening for verification", async () => {
  for (const condition of [0,1]) for (const skip of [false,true]) for (const language of ["eng","kor"]) {
    const {app,state} = makeApp({condition,skip,language});
    await app.startExperiment();
    assert.equal(state.runs,1);
    const tasks = Array.from(state.timeline, trial => trial.data?.task);
    assert.deepEqual(tasks.slice(0,3),["consent","eligibility","demographics"]);
    const musicPosition = tasks.indexOf("musical_sophistication");
    assert.equal(tasks.filter(task => task === "demographics").length,1);
    assert.equal(tasks.filter(task => task === "personality_traits").length,12);
    assert.deepEqual(tasks.slice(musicPosition),[...Array(2).fill("musical_sophistication"),...Array(12).fill("personality_traits"),"debrief"]);
    const music = state.timeline.slice(musicPosition, musicPosition + 2);
    assert.deepEqual(Array.from(music, trial => trial.questions.length), [12,11]);
    assert(music.every(trial => trial.data.questionnaire_language === (language === "eng" ? "en" : "ko")));
    assert(music.every(trial => trial.data.is_placeholder === false));
    const bigFive = state.timeline[musicPosition + 2];
    assert.equal(bigFive.data.questionnaire_language, language === "eng" ? "en" : "ko");
    assert.equal(state.properties.verification_skip_sessions,skip);
    assert.equal(app.getCompleted(),0);
    assert.equal(state.properties.sessions_completed,0);
    if (skip) {
      assert.equal(state.metadataRequests,0);
      assert.equal(state.samplingRequests.length,0);
      assert.equal(musicPosition,3);
      assert.equal(state.timeline.some(trial => trial.timeline),false);
    } else {
      assert.equal(state.metadataRequests,1);
      assert.equal(tasks.includes("second_session_choice"),false);
      const main = getMainSession(state);
      assert.equal(main.data.session_number,1);
      assert.equal(state.timeline[musicPosition - 1],main);
      main.on_timeline_finish();
      assert.equal(app.getCompleted(),1);
      assert.equal(state.properties.sessions_completed,1);
    }
  }
});

test("all 56 concurrent starts use the frozen playback order, practice clips and original source positions", async () => {
  const batch = {...testBatch,start_number:123};
  const selected = await Promise.all(batch.lists.map(async (id,i) => {
    const list = byId.get(id);
    const {app,state} = makeApp({skip:false,batch,number:123+i});
    await app.startExperiment();
    assert.equal(state.samplingRequests.length,1);
    assert.equal(state.properties.condition,list.condition);
    assert.equal(state.properties.stimulus_pool_size,600);
    assert.equal(state.properties.stimulus_first_number,1);
    const audio = sid => `audio/${sid}.mp3`;
    const {practiceAudioFiles,audioFiles} = app.experimentConfig;
    assert.deepEqual(Array.from(practiceAudioFiles),list.practice_stimulus_ids.map(audio));
    assert.deepEqual(Array.from(audioFiles),list.main_stimulus_ids.map(audio));
    const instructions = state.timeline.findIndex(trial=>trial.data?.task === "instructions");
    assert.deepEqual(Array.from(state.timeline[instructions+1].audio),Array.from(practiceAudioFiles));
    const trials = getMainSession(state).timeline;
    assert.deepEqual(Array.from(trials[0].audio),Array.from(audioFiles));
    const main = list.condition === "condition_1"
      ? Array.from(trials[1].timeline_variables,row=>[row.stimulusId,row.sourceIndex,row.workId])
      : Array.from(trials.filter(row=>row.data?.task==="excerpt_listening"),
          ({data})=>[data.stimulus_id,data.source_index,data.work_id]);
    assert.deepEqual(main,list.main_stimulus_ids.map(sid=>
      [sid,list.main_selection_order.indexOf(sid)+1,"WORK_"+Number(sid)]));
    return id;
  }));
  assert.equal(new Set(selected).size,56);
  assert(selected.every((id,i)=>byId.get(id).condition === (i%2 ? "condition_2" : "condition_1")));
});

test("appending reissues preserves same-tab assignments and uses only the specified lists", async () => {
  const original = {...testBatch,start_number:2};
  const sources = [37,54,11,40,25,43];
  const batch = {...original,reissue_start_number:65,
    reissue_lists:sources.map(n=>original.lists[n-original.start_number])};
  const storage = new Map();
  const first = makeApp({skip:false,number:40,batch:original,storage});
  await first.app.startExperiment();
  const refresh = makeApp({skip:false,number:65,batch,storage});
  await refresh.app.startExperiment();
  assert.equal(refresh.state.samplingRequests.length,0);
  assert.equal(refresh.app.experimentConfig.datapipeConditionNumber,40);
  assert.deepEqual(Array.from(refresh.app.experimentConfig.audioFiles),
                   Array.from(first.app.experimentConfig.audioFiles));
  for (const number of [...sources,57,65,66,67,68,69,70]) {
    const source = number < 65 ? number : sources[number-65];
    const {app,state} = makeApp({skip:false,number,batch});
    await app.startExperiment();
    const selected = byId.get(original.lists[source-original.start_number]);
    assert.equal(state.runs,1);
    assert.equal(state.properties.condition,selected.condition);
    if (number >= 65) assert.equal(selected.condition, [66,68].includes(number) ? "condition_1" : "condition_2");
    assert.equal(app.experimentConfig.datapipeConditionNumber,number);
    assert.equal(app.experimentConfig.listNumber,selected.list_number);
    assert.equal(app.experimentConfig.condition,selected.condition);
    assert.deepEqual(Array.from(app.experimentConfig.audioFiles),
                     selected.main_stimulus_ids.map(id => `audio/${id}.mp3`));
  }
  for (const number of [58,59,60,61,62,63,64,71]) {
    const closed = makeApp({skip:false,number,batch});
    await closed.app.startExperiment();
    assert.equal(closed.state.runs,0);
  }
});

test("replacement slots can all belong to one condition and cannot wrap", async () => {
  const batch = {...testBatch,start_number:998,lists:initialOrder[1].slice(-2)};
  for (const number of [997,998,999,0]) {
    const {app,state,context} = makeApp({skip:false,number,batch});
    await app.startExperiment();
    if (number >= 998) {
      assert.equal(state.properties.condition,"condition_2");
      assert.equal(state.runs,1);
    } else {
      assert.equal(state.runs,0);
      assert.match(context.document.body.textContent,/STARTUP_FAILED/);
    }
    assert.equal(state.requests.length,0);
  }
  for (const number of [1000,-1,"998",null,998.5]) {
    const {app,state} = makeApp({skip:false,number,batch});
    await assert.rejects(app.startExperiment(),/CONDITION_RESPONSE_INVALID/);
    assert.equal(state.runs,0);
    assert.equal(state.samplingRequests.length,1);
  }
});

test("a same-tab refresh reuses the number only for the same participant and batch", async () => {
  const storage = new Map();
  const first = makeApp({skip:false,number:45,storage});
  await first.app.startExperiment();
  const again = makeApp({skip:false,number:46,storage});
  await again.app.startExperiment();
  assert.equal(again.state.samplingRequests.length,0);
  assert.deepEqual(Array.from(again.app.experimentConfig.audioFiles),Array.from(first.app.experimentConfig.audioFiles));
  assert(!JSON.stringify([...storage]).includes(connectId));
  for (const opts of [{search:"?participantId=AnotherTest"}, {batch:{...testBatch,start_number:43}}]) {
    const next = makeApp({skip:false,number:46,storage,...opts});
    await next.app.startExperiment();
    assert.equal(next.state.samplingRequests.length,1);
  }
});

test("unavailable storage and interrupted requests cannot consume extra numbers on refresh", async () => {
  const blocked = makeApp({skip:false});
  blocked.context.sessionStorage.setItem = () => { throw new Error("Storage blocked"); };
  await assert.rejects(blocked.app.startExperiment(),/Storage blocked/);
  assert.equal(blocked.state.samplingRequests.length,0);
  const storage = new Map();
  const first = makeApp({skip:false,storage});
  const fetch = first.context.fetch;
  first.context.fetch = async (url,options) => {
    const response = await fetch(url,options);
    if (url.endsWith("/condition/")) throw new Error("Connection lost");
    return response;
  };
  await assert.rejects(first.app.startExperiment(),/Connection lost/);
  assert.equal(first.state.samplingRequests.length,1);
  const reload = makeApp({skip:false,storage});
  await assert.rejects(reload.app.startExperiment(),/ASSIGNMENT_UNCONFIRMED/);
  assert.equal(reload.state.samplingRequests.length,0);
  assert.equal(reload.state.runs,0);
});

test("closed batches, invalid schedules and local previews consume no numbers", async () => {
  for (const batch of [{...testBatch,start_number:null},{...testBatch,lists:[]}]) {
    const {startup,status} = startupHarness("eng");
    const {app,state} = makeApp({skip:false,batch,startup});
    startup.stylesLoaded();
    await app.startExperiment();
    assert.match(status.textContent,/no available survey places/);
    assert.equal(state.runs,0);
    assert.equal(state.samplingRequests.length,0);
  }
  for (const changes of [{start_number:950},{start_number:-1},{lists:["bad"]},
    {reissue_lists:["bad"]},{reissue_lists:[testBatch.lists[0],testBatch.lists[0]]},
    {reissue_lists:[testBatch.lists[0]]},
    {reissue_start_number:95,reissue_lists:[testBatch.lists[0]]},
    {reissue_start_number:999,reissue_lists:testBatch.lists.slice(0,2)},
    {lists:[testBatch.lists[0],testBatch.lists[0]]},{sampling_plan_version:"other"}]) {
    const {app,state} = makeApp({skip:false,batch:{...testBatch,...changes}});
    await assert.rejects(app.startExperiment(),/STIMULUS_BATCH/);
    assert.equal(state.samplingRequests.length,0);
  }
  for (const mutate of [
    row=>row.practice_stimulus_ids[0]=row.main_stimulus_ids[1],
    row=>row.main_stimulus_ids.pop(),
    row=>row.main_selection_order[0]="0601",
    row=>row.main_stimulus_ids[0]=row.main_stimulus_ids[1],
    row=>row.condition="condition_3",
    row=>row.practice_stimulus_ids[1]="0601"
  ]) {
    const lists = structuredClone(schedule);
    mutate(lists.lists.at(-1));
    const {app,state} = makeApp({skip:false,lists});
    await assert.rejects(app.startExperiment(),/STIMULUS_LIST_INVALID/);
    assert.equal(state.samplingRequests.length,0);
  }
  const local = makeApp({skip:false});
  local.context.location.hostname="localhost";
  await assert.rejects(local.app.startExperiment(),/LOCAL_CONDITION_REQUEST_BLOCKED/);
  assert.equal(local.state.samplingRequests.length,0);
});

test("practice uses one fresh reserved clip per attempt, permits early exit and disables a fourth attempt", async () => {
  for (const condition of [0,1]) for (const completedAttempts of [1,2,3]) {
    const {app,state} = makeApp({condition,skip:false});
    await app.startExperiment();
    const position = state.timeline.findIndex(trial=>trial.data?.task === "instructions");
    assert(state.timeline[position].pages.at(-1).includes("최대 3회"));
    const attempts = state.timeline[position + 2].timeline;
    assert.equal(attempts.length,3);
    const originalBatches = JSON.stringify(app.experimentConfig);
    for (const [index,attempt] of attempts.entries()) {
      assert.equal(attempt.conditional_function(),index < completedAttempts);
      if (index >= completedAttempts) continue;
      const start = attempt.timeline[0];
      const decision = attempt.timeline.at(-1);
      const startRow = {};
      start.on_finish(startRow);
      assert.equal(startRow.practice_attempt,index + 1);
      const responseNodes = attempt.timeline.slice(1,-1);
      const leaves = condition === 0 ? responseNodes[0].timeline : responseNodes;
      assert.equal(leaves.length,3);
      const [listening,emotion,familiarity] = leaves;
      assert.equal(emotion.data.task,condition === 0 ? "free_response" : "dimensional_rating");
      assert(leaves.every(node=>node.data.phase === "practice"));
      if (condition === 0) {
        assert.equal(responseNodes[0].timeline_variables.length,1);
        assert.equal(responseNodes[0].timeline_variables[0].audioFile,app.experimentConfig.practiceAudioFiles[index]);
      } else {
        assert.equal(listening.stimulus,app.experimentConfig.practiceAudioFiles[index]);
      }
      const listeningRow = {}, familiarityRow = {response:{familiarity:8}};
      state.now = 10000 * (index + 1); listening.on_finish(listeningRow);
      state.now += 500; familiarity.on_finish(familiarityRow);
      assert.equal(listeningRow.practice_attempt,index + 1);
      assert.equal(familiarityRow.practice_attempt,index + 1);
      assert.equal(familiarityRow.familiarity_rating_1_to_9,9);
      assert.equal(familiarityRow.response_time_seconds,0.5);
      assert.equal(/\bdisabled\b/.test(decision.button_html("다시 연습하기",0)),index === 2);
      assert.equal(/\bdisabled\b/.test(decision.button_html("본 실험 시작",1)),false);
      if (index === 2) assert.throws(()=>decision.on_finish({response:0}),/PRACTICE_DECISION_INVALID/);
      assert.throws(()=>decision.on_finish({response:null}),/PRACTICE_DECISION_INVALID/);
      const decisionRow = {response:index < completedAttempts - 1 ? 0 : 1};
      decision.on_finish(decisionRow);
      assert.equal(decisionRow.practice_attempt,index + 1);
      assert.equal(decisionRow.repeat_practice,index < completedAttempts - 1);
    }
    assert.equal(JSON.stringify(app.experimentConfig),originalBatches);
    assert.equal(state.samplingRequests.length,1);
  }
});

test("all 600 runtime clips have metadata and both conditions retain the new work IDs", async () => {
  const metadataCsv = await readFile(new URL("../audio/Cowen_metadata.csv",import.meta.url),"utf8");
  const expected = Array.from({length:600},(_,i)=>`${String(i+1).padStart(4,"0")}.mp3`);
  for (const condition of [0,1]) {
    const {app,state} = makeApp({condition,skip:false,metadataCsv});
    assert.equal(app.experimentConfig.stimulusPoolSize,600);
    const workIds = app.parseStimulusMetadata(metadataCsv);
    assert.deepEqual([...workIds.keys()].sort(),expected);
    await app.startExperiment();
    const main = getMainSession(state).timeline;
    const mapped = condition === 0 ? main[1].timeline_variables.map(row=>[row.audioFile,row.workId])
      : main.filter(trial=>trial.data?.task === "excerpt_listening").map(trial=>[trial.data.audio_file,trial.data.work_id]);
    assert.equal(mapped.length,30);
    for (const [file,workId] of mapped) assert.equal(workId,workIds.get(file.split("/").pop()));
    await access(new URL(`../${app.experimentConfig.calibrationAudioFile}`,import.meta.url));
  }
  await Promise.all(expected.map(filename=>access(new URL(`../audio/${filename}`,import.meta.url))));
});

test("incompatible pools and overlapping practice clips fail explicitly", async () => {
  const undersized = makeApp({skip:false,poolSize:32});
  await assert.rejects(undersized.app.startExperiment(),/STIMULUS_POOL_CONFIG_INVALID/);
  assert.equal(undersized.state.runs,0);
  for (const step of [0,-20,1.5,undefined,Number.MAX_SAFE_INTEGER]) {
    const {app,state} = makeApp({skip:false});
    app.experimentConfig.stimulusNumberStep = step;
    await assert.rejects(app.startExperiment(),/STIMULUS_POOL_CONFIG_INVALID/);
    assert.equal(state.metadataRequests,0);
    assert.equal(state.runs,0);
  }
  const missingMetadata = makeApp({skip:false,metadataCsv:"stimulus_id,work_id\n0001,WORK_1"});
  await assert.rejects(missingMetadata.app.startExperiment(),/STIMULUS_METADATA_MISSING_CLIP/);
  assert.equal(missingMetadata.state.runs,0);
  assert.equal(missingMetadata.state.samplingRequests.length,0);
  for (const condition of [0,1]) {
    const {app} = makeApp({condition,skip:false});
    await app.startExperiment();
    app.experimentConfig.practiceAudioFiles[0] = app.experimentConfig.audioFiles[0];
    assert.throws(()=>app.buildIntroductionAndPractice(),/PRACTICE_STIMULI_INVALID/);
  }
});

test("both languages and conditions go from Big Five to debrief without participant contact fields", async () => {
  for (const condition of [0,1]) for (const skip of [false,true]) for (const language of ["eng","kor"]) {
    const {app,state} = makeApp({condition,skip,language});
    await app.startExperiment();
    assert.equal(state.timeline.at(-2).data.task,"personality_traits");
    assert.equal(state.timeline.at(-1).data.task,"debrief");
    const definitions = JSON.stringify(translationScreenDefinitions(state));
    assert.doesNotMatch(definitions,/contact_information|phone_number|email_address|participant-phone|participant-email|type=\\"(?:tel|email)\\"/);
    assert.match(state.timeline.at(-1).stimulus,/ben701@kaist.ac.kr/);
    assert.doesNotMatch(state.timeline.at(-1).stimulus,/connect.cloudresearch.com/);
  }
});

test("both conditions save all six files without collecting participant contacts", async () => {
  for (const condition of [0,1]) for (const skip of [false,true]) for (const language of ["eng","kor"]) {
    const {app,state} = makeApp({condition,skip,language});
    await app.startExperiment();
    if (!skip) getMainSession(state).on_timeline_finish();
    finishRows(state,language,state.properties.condition);
    const original = structuredClone(state.rows);
    await app.finishSurveyAndSave();
    assert.equal(state.requests.length,6);
    const [json,...csvs] = state.requests.map(request => request.parsed);
    const saved = JSON.parse(json.data);
    assert.deepEqual(saved.trials,original);
    assert.doesNotMatch(json.data,/contact_information|phone_number|email_address/);
    for (const file of csvs) {
      assert(!parseCsv(file.data)[0].some(field => ["phone_number","email_address"].includes(field)));
    }
    assert.deepEqual(state.rows,original);
    assert.equal(state.nodes["save-status"].textContent,language === "eng"
      ? "Your responses have been saved. Thank you for participating."
      : "응답이 저장되었습니다. 참여해 주셔서 감사합니다.");
  }
});

test("six successful files share the session ID, and only the linkage file includes the Connect ID", async () => {
  for (const language of ["eng","kor"]) {
    const {app,state} = makeApp({language});
    await app.startExperiment();
    finishRows(state,language);
    const original = structuredClone(state.rows);
    const pending = app.finishSurveyAndSave();
    await flush(); await pending;
    assert.equal(state.requests.length,6);
    assert.equal(app.finishSurveyAndSave(),pending);
    const [json,main,procedural,bigfive,gmsi,connect] = state.requests.map(request => request.parsed);
    assert.equal(json.filename,`CCM_ccm_draft_13_${sessionId}.json`);
    assert.equal(main.filename,`CCM_ccm_draft_13_${sessionId}.csv`);
    assert.equal(procedural.filename,`CCM_ccm_draft_13_${sessionId}_procedural.csv`);
    assert.equal(bigfive.filename,`CCM_ccm_draft_13_${sessionId}_bigfive.csv`);
    assert.equal(gmsi.filename,`CCM_ccm_draft_13_${sessionId}_gmsi.csv`);
    assert.equal(connect.filename,`CCM_ccm_draft_13_${sessionId}_connect.csv`);
    assert.deepEqual(parseCsv(connect.data),[
      ["session_id","connect_participant_id"],[sessionId,connectId]
    ]);
    assert(!connect.filename.includes(connectId));
    for (const file of [json,main,procedural,bigfive,gmsi]) {
      assert(!file.data.includes(connectId));
      assert(!file.data.includes("connect_participant_id"));
    }
    const envelope = JSON.parse(json.data);
    assert.deepEqual(envelope.trials, original);
    assert.equal(envelope.session_id, sessionId);
    const mainParsed = parseCsv(main.data);
    assert.deepEqual(mainParsed,[ ["trial_no","work_id","session_id","familiarity","response_time_seconds"] ]);
    const procedureParsed = parseCsv(procedural.data);
    assert.deepEqual(procedureParsed[1],[sessionId,"","0","30","true","yes","no","no","no","0","0"]);
    const resultParsed = parseCsv(bigfive.data);
    assert.equal(resultParsed[1][resultParsed[0].indexOf("session_id")],sessionId);
    assert.equal(resultParsed[1][resultParsed[0].indexOf("completed_at")],envelope.completed_at);
    const musicParsed = parseCsv(gmsi.data);
    assert.equal(musicParsed[0].length,24);
    const expectedMusicIds = ["AE_01","AE_02","AE_05","AE_07","EM_01","EM_02","EM_03","EM_04","EM_05","EM_06",
      "MT_01","MT_02","MT_03","MT_06","MT_07","PA_04","PA_08","SA_01","SA_02","SA_03","SA_04","SA_05","SA_06"];
    assert.deepEqual(musicParsed[0],["session_id",...expectedMusicIds]);
    assert.equal(musicParsed[1][0],sessionId);
    assert.deepEqual(musicParsed[1].slice(1).map(Number),Array.from({length:23},(_,i)=>i%7+1));
    const musicPages = envelope.trials.filter(row=>row.task==="musical_sophistication");
    assert.deepEqual(musicPages.map(row=>Object.keys(row.response).length),[12,11]);
    assert.deepEqual(musicPages.flatMap(row=>row.gmsi_answers.map(answer=>answer.id)),expectedMusicIds);
    assert(musicPages.every(row=>row.questionnaire_version==="gold_msi_general_emotion_23_v1"));
    const emotionNegative = musicPages[0].gmsi_answers.find(answer=>answer.id==="EM_02");
    assert.equal(emotionNegative.negative,true);
    assert.equal(emotionNegative.response_index,5);
    assert.equal(emotionNegative.response_1_to_7,6);
    assert.deepEqual(state.rows,original);
    assert.equal(state.nodes["save-reference"].hidden,true);
    assert.equal(state.nodes["save-retry"].hidden,true);
    assert.equal(/Big Five|N_score|CSV|JSON|high|neutral/.test(state.nodes["save-status"].textContent),false);
  }
});

test("normal runs export 30 music trials for either condition and preserve raw JSON", async () => {
  for (const condition of [0,1]) {
    const {app,state} = makeApp({condition,skip:false});
    await app.startExperiment();
    getMainSession(state).on_timeline_finish();
    finishRows(state,"kor",state.properties.condition);
    const before = structuredClone(state.rows);
    await app.finishSurveyAndSave();
    assert.equal(state.requests.length,6);
    const [json,experiment,procedure] = state.requests.map(request=>request.parsed);
    const envelope = JSON.parse(json.data);
    assert.equal(envelope.sessions_completed,1);
    assert.deepEqual(envelope.trials,before);
    const mainRows = envelope.trials.filter(row => row.phase === "main");
    assert.equal(mainRows.length,90);
    assert(mainRows.every(row => row.session_number === 1));
    const parsed = parseCsv(experiment.data);
    assert.equal(parsed.length,31);
    assert.equal(parsed.at(-1)[0],"30");
    assert.equal(parsed[0][2],"session_id");
    assert.equal(parsed[1][2],sessionId);
    assert.equal(parsed[0].includes("task"),false);
    assert.equal(parsed[0].includes("stimulus_id"),false);
    assert.equal(parsed[0].includes("experiment_version"),false);
    if (condition === 1) {
      const column = parsed[0].indexOf("predictability");
      assert.equal(column,parsed[0].indexOf("certainty") + 1);
      const emotionRows = mainRows.filter(row => row.task === "dimensional_rating");
      assert.equal(emotionRows.length,30);
      for (const [index,row] of emotionRows.entries()) {
        assert.equal(row.rating_predictability,row.response.predictability + 1);
        assert.equal(Number(parsed[index + 1][column]),row.rating_predictability);
      }
    } else {
      assert.equal(parsed[0].includes("predictability"),false);
    }
    const summary = parseCsv(procedure.data);
    assert.equal(summary[1][1],condition === 0 ? "condition_1" : "condition_2");
    assert.equal(summary[1][2],"1");
    assert.equal(summary[1][summary[0].indexOf("practice_sessions_completed")],"2");
    assert.deepEqual(state.rows,before);
  }
});

test("main response counters follow presentation order and match within each of the 30 clips", async () => {
  for (const condition of [0,1]) for (const language of ["kor","eng"]) {
    const {app,state,context} = makeApp({condition,language,skip:false});
    await app.startExperiment();
    const {display, document, counters} = createEmotionDom();
    state.display = display;
    context.document.createElement = document.createElement;
    context.navigator = {platform:"Win32"};

    const trials = getMainSession(state).timeline;
    if (condition === 0) {
      assert.equal(trials[1].randomize_order,false);
      assert.throws(()=>trials[1].timeline[2].on_load(),/TRIAL_COUNTER_INVALID/);
    } else {
      const list = byId.get(testBatch.lists[condition]);
      assert.equal(trials[1].data.source_index,list.main_selection_order.indexOf(list.main_stimulus_ids[0])+1);
    }
    for (let index=0;index<30;index++) {
      const [listening,emotion,familiarity] = condition === 0
        ? trials[1].timeline : trials.slice(1 + index * 3,4 + index * 3);
      counters.length = 0;
      state.now = 10000 + index * 1000;
      const listeningRow = {};
      listening.on_finish(listeningRow);
      assert.deepEqual(Object.keys(listeningRow),["excerpt_ended_at_ms"]);
      emotion.on_start?.();
      emotion.on_load();
      familiarity.on_load();
      assert.deepEqual(counters,[
        {selector:condition === 0 ? "#jspsych-html-button-response-btngroup" : "#jspsych-survey-likert-next",text:`${index + 1}/30`,className:"trial-counter"},
        {selector:"#jspsych-survey-likert-next",text:`${index + 1}/30`,className:"trial-counter"}
      ]);
      state.now += 500;
      const familiarityRow = {response:{familiarity:4}};
      familiarity.on_finish(familiarityRow);
      assert.equal(familiarityRow.response_time_seconds,0.5);
      assert.equal(familiarityRow.familiarity_rating_1_to_9,5);
    }

    counters.length = 0;
    const position = state.timeline.findIndex(trial=>trial.data?.task === "instructions");
    for (const attempt of state.timeline[position + 2].timeline) {
      const responses = attempt.timeline.slice(1,-1);
      const [,emotion,familiarity] = condition === 0 ? responses[0].timeline : responses;
      emotion.on_start?.();
      emotion.on_load();
      familiarity.on_load();
    }
    for (const trial of state.timeline.filter(trial=>trial.data?.phase === "questionnaire")) {
      trial.on_load?.();
    }
    assert.deepEqual(counters,[]);
  }
});

test("actual trial callbacks time from clip end to familiarity submission across both response formats and practice", async () => {
  for (const condition of [0,1]) for (const phase of ["practice","main"]) {
    const {app,state} = makeApp({condition,skip:false});
    await app.startExperiment();
    const builder = condition === 0 ? app.buildCondition1Trials : app.buildCondition2Trials;
    const trials = builder({audioFiles:["audio/0020.mp3"],phase});
    const [listening,,familiarity] = condition === 0 ? trials[1].timeline : trials.slice(1,4);
    const listeningRow = {}, familiarityRow = {response:{familiarity:8}};
    assert.throws(()=>familiarity.on_finish(familiarityRow),/TIMING_INVALID/);
    state.now = 100000;
    listening.on_finish(listeningRow);
    state.now = 109500;
    familiarity.on_finish(familiarityRow);
    assert.equal(listeningRow.excerpt_ended_at_ms,100000);
    assert.equal(familiarityRow.familiarity_completed_at_ms,109500);
    assert.equal(familiarityRow.response_time_seconds,9.5);
    assert.equal(familiarityRow.familiarity_rating_1_to_9,9);
    state.now = 200000; listening.on_finish({});
    state.now = 200300; familiarity.on_finish(familiarityRow);
    assert.equal(familiarityRow.response_time_seconds,0.3);
  }
});

test("invalid experiment or procedural data prevents every upload", async () => {
  for (const [code,mutate] of [
    ["SAVE_CSV_SERIALIZE",state=>{state.rows.splice(state.rows.findLastIndex(row=>row.phase === "main" && row.task === "familiarity"),1);}],
    ["SAVE_CSV_SERIALIZE",state=>{state.rows.find(row=>row.phase === "main" && row.task === "familiarity").response_time_seconds = 0;}],
    ["SAVE_PROCEDURAL_SERIALIZE",state=>{delete state.rows.find(row=>row.task === "eligibility").response.eligibility_4;}],
    ["SAVE_PROCEDURAL_SERIALIZE",state=>{state.rows.find(row=>row.task === "eligibility").response.eligibility_3 = "invalid";}],
    ["SAVE_PROCEDURAL_SERIALIZE",state=>{state.rows.find(row=>row.task === "instructions").rt = NaN;}]
  ]) {
    const {app,state} = makeApp({skip:false}); await app.startExperiment();
    getMainSession(state).on_timeline_finish();
    finishRows(state); mutate(state);
    app.finishSurveyAndSave(); await flush();
    assert.equal(state.requests.length,0);
    assert.equal(state.display.dataset.submissionCode,code);
    assert.equal(state.nodes["save-reference"].hidden,false);
  }
});

test("missing, invalid or inconsistent predictability stops preparation before any upload", async () => {
  const mutations = [
    row => { delete row.response.predictability; },
    row => { row.response.predictability = 9; },
    row => { row.rating_predictability = row.response.predictability + 2; }
  ];
  for (const language of ["eng", "kor"]) for (const mutate of mutations) {
    const {app,state} = makeApp({condition:1,language,skip:false});
    await app.startExperiment();
    getMainSession(state).on_timeline_finish();
    finishRows(state,language,"condition_2");
    mutate(state.rows.find(row => row.task === "dimensional_rating"));
    const before = structuredClone(state.rows);
    app.finishSurveyAndSave();
    await flush();
    assert.equal(state.requests.length,0);
    assert.equal(state.display.dataset.submissionCode,"SAVE_CSV_SERIALIZE");
    assert.equal(state.nodes["save-download"].hidden,true);
    assert.deepEqual(state.rows,before);
  }
});

test("sending has only the exact localized message; completion waits for confirmation of the Connect linkage file", async () => {
  for (const language of ["eng","kor"]) {
    let release;
    const {app,state} = makeApp({language, upload:async number => number === 6
      ? new Promise(resolve => {release=()=>resolve({status:201,json:async()=>({message:"Success"})});})
      : {status:201,json:async()=>({message:"Success"})}});
    await app.startExperiment(); finishRows(state,language);
    let resolved=false;
    const promise=app.finishSurveyAndSave(); promise.then(()=>{resolved=true;});
    assert.equal(app.finishSurveyAndSave(),promise);
    await flush();
    assert.equal(state.requests.length,6);
    assert.equal(resolved,false);
    assert.equal(state.nodes["save-status"].textContent,language === "eng" ? "Sending results. Do not close the tab" : "결과를 전송중입니다. 창을 닫지 말고 잠시만 기다려 주십시오");
    assert.equal(state.nodes["save-reference"].hidden,true);
    assert.equal(state.nodes["save-retry"].hidden,true);
    assert.equal(state.nodes["save-download"].hidden,true);
    assert.equal(state.nodes["save-recovery-help"].hidden,true);
    assert.equal(state.nodes["save-completion"].hidden,true);
    assert.equal(state.archives.length,0);
    release(); await flush(); await promise;
    assert.equal(resolved,true);
    assert.equal(state.nodes["save-completion"].hidden,false);
    assert.equal(state.nodes["save-completion-link"].textContent,language === "eng"
      ? "Confirm survey completion on CloudResearch Connect"
      : "CloudResearch Connect에서 설문 완료 확인하기");
  }
});

test("failure at each file position reveals ID, hides technical details, and retry skips saved files", async () => {
  for (const failedPosition of [1,2,3,4,5,6]) {
    let fail=true;
    const {app,state} = makeApp({upload:async number => {
      if (number === failedPosition && fail) {fail=false;throw new Error("PRIVATE_SERVER_DETAIL");}
      return {status:201,json:async()=>({message:"Success"})};
    }});
    await app.startExperiment(); finishRows(state);
    const promise = app.finishSurveyAndSave(); await flush();
    assert.equal(state.requests.length,failedPosition);
    assert.equal(state.nodes["save-completion"].hidden,true);
    assert.equal(state.nodes["save-reference"].hidden,false);
    assert(state.nodes["save-reference"].textContent.includes(sessionId));
    assert.equal(state.nodes["save-retry"].disabled,true);
    assert.equal(state.nodes["save-retry"].hidden,false);
    assert.equal(state.nodes["save-download"].hidden,failedPosition === 6);
    if (failedPosition === 6) {
      assert.equal(state.display.dataset.submissionFile,"CONNECT_CSV");
      assert.equal(state.archives.length,0);
    }
    assert.equal(/SAVE_|PRIVATE|HTTP|JSON|CSV|OSF/.test(state.nodes["save-status"].textContent),false);
    const failedRequest = state.requests.at(-1).body;
    await state.nodes["save-retry"].listeners.click();
    assert.equal(state.requests.length,failedPosition);
    const cooldown = [...state.timers.values()].find(timer=>timer.delay===5000);
    assert(cooldown); cooldown.callback();
    const retry = state.nodes["save-retry"].listeners.click();
    const concurrent = state.nodes["save-retry"].listeners.click();
    await retry; await concurrent; await promise;
    assert.equal(state.requests[failedPosition].body,failedRequest);
    assert.equal(state.requests.length,7);
    assert.equal(state.nodes["save-reference"].hidden,true);
    assert.equal(state.nodes["save-download"].hidden,true);
    assert.equal(state.nodes["save-recovery-help"].hidden,true);
    assert.equal(state.nodes["save-completion"].hidden,false);
    if (failedPosition < 6) {
      assert.equal(state.revokedUrls.length,1);
      const archived = await readResultsZip(state.archives[0]);
      const completed = state.requests.slice(0,failedPosition-1).concat(state.requests.slice(failedPosition,-1));
      assert.deepEqual(archived,completed.map(request=>({filename:request.parsed.filename,data:request.parsed.data})));
      assert(archived.every(file=>!file.data.includes(connectId)));
    } else {
      assert.equal(state.revokedUrls.length,0);
    }
  }
});

test("queue, duplicate, rejection and malformed confirmations never claim success", async () => {
  const cases = [
    {status:202,body:{},state:"queued"},
    {status:201,body:{queued:true,message:"Success"},state:"queued"},
    {status:409,jsonError:true,state:"duplicate"},
    {status:400,body:{error:"FILE_EXISTS"},state:"duplicate"},
    {status:400,body:{error:"UPLOAD_ERROR"},state:"unconfirmed"},
    {status:500,body:{error:"UPLOAD_EXCEPTION"},state:"unconfirmed"},
    {status:400,body:{error:"INVALID_DATA"},state:"rejected"},
    {status:201,body:{message:"Success",error:"UNKNOWN_PRIVATE_ERROR"},state:"rejected"},
    {status:200,body:{message:"Success"},state:"unconfirmed"},
    {status:201,body:{message:"Unexpected"},state:"unconfirmed"},
    {status:201,jsonError:true,state:"unconfirmed"},
    {status:503,body:{},state:"unconfirmed"}
  ];
  for (const failure of cases) {
    const {app,state} = makeApp({upload:async () => ({status:failure.status,json:async()=>{if(failure.jsonError)throw new SyntaxError("PRIVATE_BODY");return failure.body;}})});
    await app.startExperiment(); finishRows(state);
    let resolved=false;
    app.finishSurveyAndSave().then(()=>{resolved=true;}); await flush();
    assert.equal(resolved,false);
    assert.equal(state.requests.length,1);
    assert.equal(state.nodes["save-reference"].hidden,false);
    assert.equal(state.nodes["save-retry"].hidden,failure.state!=="unconfirmed");
    assert.equal(state.nodes["save-download"].hidden,false);
    assert.equal((await readResultsZip(state.archives[0])).length,5);
    assert.equal(/PRIVATE|SAVE_|DP_|HTTP|CSV|JSON|OSF/.test(state.nodes["save-status"].textContent),false);
  }
});

test("recovery ZIP contains all four CSVs and full JSON in both conditions/languages after a partial upload", async () => {
  for (const language of ["kor","eng"]) for (const conditionNumber of [0,1]) {
    const condition = conditionNumber === 0 ? "condition_1" : "condition_2";
    const {app,state} = makeApp({language,condition:conditionNumber,skip:false,upload:async number=>{
      if (number === 3) throw new Error("TEST_NETWORK_FAILURE");
      return {status:201,json:async()=>({message:"Success"})};
    }});
    await app.startExperiment();
    getMainSession(state).on_timeline_finish();
    finishRows(state,language,condition);
    const before = structuredClone(state.rows);
    let resolved=false;
    app.finishSurveyAndSave().then(()=>{resolved=true;});
    await flush();
    assert.equal(resolved,false);
    assert.equal(state.requests.length,3);
    const files = await readResultsZip(state.archives[0]);
    const envelope = JSON.parse(files[0].data);
    const recoveredMusic = parseCsv(files.find(file=>file.filename.endsWith("_gmsi.csv")).data);
    assert.equal(recoveredMusic[0].length,24);
    assert.equal(recoveredMusic[0].filter(id=>id==="EM_04").length,1);
    assert.equal(recoveredMusic[1][recoveredMusic[0].indexOf("EM_02")],"6");
    const {trials,datapipe_condition_number,list_number,...metadata} = envelope;
    assert.equal(datapipe_condition_number,testBatch.start_number + conditionNumber);
    assert.equal(list_number,byId.get(testBatch.lists[conditionNumber]).list_number);
    const datasetLanguage = language === "kor" ? "ko" : "en";
    assert.deepEqual(trials,before);
    assert.deepEqual(files.map(file=>file.data),[
      files[0].data,
      createExperimentCsv(before,metadata),
      createProceduralCsv(before,metadata),
      createBigFiveCsv(before,datasets[datasetLanguage],metadata),
      createGmsiCsv(before,gmsiDatasets[datasetLanguage],metadata)
    ]);
    assert(files.every(file=>file.filename.includes(sessionId)));
    assert.equal(files.filter(file=>file.filename.endsWith(".csv")).length,4);
    assert.equal(files.filter(file=>file.filename.endsWith(".json")).length,1);
    for (let index=0;index<state.requests.length;index++) {
      assert.equal(files[index].filename,state.requests[index].parsed.filename);
      assert.equal(files[index].data,state.requests[index].parsed.data);
    }
    assert.equal(state.nodes["save-download"].download,`CCM_ccm_draft_13_${sessionId}.zip`);
    assert.equal(state.nodes["save-download"].href,"blob:TEST_1");
    assert(state.nodes["save-recovery-help"].textContent.includes("ben701@kaist.ac.kr"));
    assert.deepEqual(state.rows,before);
  }
});

test("archive-generation failure keeps upload unconfirmed and clearly reports that ZIP recovery failed", async () => {
  const {app,state} = makeApp({upload:async()=>{throw new Error("TEST_OFFLINE");},archive:()=>{throw new Error("PRIVATE_ZIP_ERROR");}});
  await app.startExperiment(); finishRows(state);
  let resolved=false;
  app.finishSurveyAndSave().then(()=>{resolved=true;}); await flush();
  assert.equal(resolved,false);
  assert.equal(state.requests.length,1);
  assert.equal(state.nodes["save-download"].hidden,true);
  assert.equal(state.nodes["save-recovery-help"].hidden,false);
  assert(state.nodes["save-recovery-help"].textContent.includes("ben701@kaist.ac.kr"));
  assert(!state.nodes["save-recovery-help"].textContent.includes("PRIVATE_ZIP_ERROR"));
  assert.equal(state.display.dataset.submissionCode,"SAVE_CONNECTION");
  assert.equal(state.display.dataset.recoveryCode,"SAVE_ZIP_PREPARE");
});

test("a rejected stylesheet or questionnaire-builder startup failure cannot start the timeline", async () => {
  const stylesheet = makeApp();
  stylesheet.context.surveyStartup.stylesReady = Promise.reject(new Error("TEST_STYLESHEET_FAILURE"));
  await assert.rejects(stylesheet.app.startExperiment(),/TEST_STYLESHEET_FAILURE/);
  assert.equal(stylesheet.state.runs,0);
  assert.equal(stylesheet.state.requests.length,0);
  assert(stylesheet.context.document.body.textContent.includes(sessionId));
  const plugin = makeApp();
  plugin.context.jsPsychSurveyLikert = undefined;
  await assert.rejects(plugin.app.startExperiment(),/PLUGIN_UNAVAILABLE/);
  assert.equal(plugin.state.runs,0);
  assert(plugin.context.document.body.textContent.includes(sessionId));
});

test("timeouts before/after headers remain unconfirmed", async () => {
  for (const afterHeaders of [false,true]) {
    const {app,state} = makeApp({upload:async (_,options) => {
      const timedOut = () => new Promise((resolve,reject)=>options.signal.addEventListener("abort",()=>reject(new Error("Abort"))));
      return afterHeaders ? {status:201,json:timedOut} : timedOut();
    }});
    await app.startExperiment(); finishRows(state);
    app.finishSurveyAndSave(); await flush();
    const timer = [...state.timers.values()].find(timer=>timer.delay===30000);
    assert(timer); timer.callback(); await flush();
    assert.equal(state.display.dataset.submissionCode,afterHeaders ? "SAVE_RESPONSE_TIMEOUT" : "SAVE_REQUEST_TIMEOUT");
    assert.equal(state.nodes["save-retry"].hidden,false);
    assert.equal(state.nodes["save-reference"].hidden,false);
    assert.equal(state.requests.length,1);
  }
});

test("incomplete/invalid Big Five stops preparation before any upload", async () => {
  for (const mutation of [
    state => state.rows.splice(state.rows.findIndex(row=>row.bigfive_page===1),1),
    state => {state.rows.find(row=>row.bigfive_page===1).response[datasets.ko.items[0].id]=null;},
    state => {state.rows.find(row=>row.bigfive_page===12).bigfive_result.N.score++;}
  ]) {
    const {app,state} = makeApp(); await app.startExperiment(); finishRows(state); mutation(state);
    app.finishSurveyAndSave(); await flush();
    assert.equal(state.requests.length,0);
    assert.equal(state.nodes["save-reference"].hidden,false);
    assert.equal(state.nodes["save-download"].hidden,true);
    assert.equal(state.archives.length,0);
    assert.equal(state.display.dataset.submissionCode,"SAVE_BIGFIVE_SERIALIZE");
  }
});

test("incomplete/invalid GMSI stops preparation before any upload", async () => {
  for (const mutation of [
    state => state.rows.splice(state.rows.findIndex(row=>row.gmsi_page===2),1),
    state => {state.rows.find(row=>row.gmsi_page===1).response.AE_01=null;},
    state => {delete state.rows.find(row=>row.gmsi_page===1).response.EM_02;},
    state => {delete state.rows.find(row=>row.gmsi_page===2).response.SA_06;},
    state => {state.rows.find(row=>row.gmsi_page===2).response.EM_06=0;},
    state => {for (const row of state.rows.filter(row=>row.gmsi_page)) row.questionnaire_id="gold_msi_general_18";},
    state => {state.rows.find(row=>row.gmsi_page===2).gmsi_answers[0].response_1_to_7=1;}
  ]) {
    const {app,state} = makeApp(); await app.startExperiment(); finishRows(state); mutation(state);
    app.finishSurveyAndSave(); await flush();
    assert.equal(state.requests.length,0);
    assert.equal(state.nodes["save-reference"].hidden,false);
    assert.equal(state.nodes["save-download"].hidden,true);
    assert.equal(state.archives.length,0);
    assert.equal(state.display.dataset.submissionCode,"SAVE_GMSI_SERIALIZE");
  }
});

test("declined consent, unfinished debrief and unavailable questionnaire never upload", async () => {
  for (const consented of [false,true]) {
    const {app,state} = makeApp(); await app.startExperiment(); finishRows(state);
    if (!consented) state.rows[0].consented=false;
    else state.rows.at(-1).debrief_acknowledged=false;
    assert.equal(app.finishSurveyAndSave(),undefined);
    assert.equal(state.requests.length,0);
  }
  const {app,state,context} = makeApp({load:async()=>{throw new Error("DATASET_MISSING");}});
  await assert.rejects(app.startExperiment(),/DATASET_MISSING/);
  assert.equal(state.runs,0);
  assert.equal(state.requests.length,0);
  assert(context.document.body.textContent.includes(sessionId));
  const musicFailure = makeApp({loadMusic:async()=>{throw new Error("GMSI_MISSING");}});
  await assert.rejects(musicFailure.app.startExperiment(),/GMSI_MISSING/);
  assert.equal(musicFailure.state.runs,0);
  assert.equal(musicFailure.state.requests.length,0);
  assert(musicFailure.context.document.body.textContent.includes(sessionId));
});


function translationScreenDefinitions(state) {
  const fields = ["preamble", "html", "stimulus", "prompt", "message", "error_message", "choices", "pages", "button_label", "button_label_previous", "button_label_next", "questions"];
  const definitions = [{progress: state.options.message_progress_bar}];
  function collect(trials) {
    for (const trial of trials) {
      const values = {task: trial.data?.task ?? null};
      for (const field of fields) {
        if (trial[field] !== undefined && typeof trial[field] !== "function") values[field] = trial[field];
      }
      if (Object.keys(values).length > 1) definitions.push(values);
      if (Array.isArray(trial.timeline)) collect(trial.timeline);
    }
  }
  collect(state.timeline);
  return JSON.parse(JSON.stringify(definitions));
}

// Includes the approved five GMSI Emotion additions and 12/11 pagination.
const approvedKoreanScreenHashes = {
  "0": "6b87ee50787679338ac3cd459a1267a96f6a1f4f50ebc3a934ca5e8fe202151e",
  "1": "3835b073fb23d6048bba99e6482e67c0cc3f6a888a85b871e78665e3357ad93e"
};

const approvedEnglishTranslations = [
  "The experiment is being loaded",
  "Please open this link on a desktop or laptop computer to participate.",
  "The experiment could not start.",
  "Please reload the page or contact ben701@kaist.ac.kr.",
  "Session ID:",
  "Please enable JavaScript to start the experiment.",
  "Progress",
  "Music and Emotion Experiment",
  "Thank you for your interest in this study at KAIST. Before you decide whether to participate, please read the information below.",
  "You will listen to short music clips and report the emotions you feel. Your responses will help us understand what emotions people experience while listening to music and how those experiences vary with individual characteristics. You will need headphones or earphones. The listening session is expected to take 30–40 minutes.",
  "We will ask for your age, gender, and level of education. We will also ask eligibility questions about hearing, hand movement, and neurological or psychiatric conditions. In addition to your responses to the music clips, we will ask about your personality and musical experience.",
  "The information you provide will be used to assess eligibility and for research analysis and will not be used for any other purposes.",
  "We also record your CloudResearch Connect participant ID to match your survey submission with your participation record on Connect.",
  "Participation is voluntary. You can stop before submitting your responses by closing this page. If you have questions about the study, please contact Hyeonyong Lee at ben701@kaist.ac.kr.",
  "If you agree to participate and to the collection and use of the information described above, click [Next]. If you do not agree, please close this page.",
  "Next",
  "Study Eligibility Questionnaire",
  "1. Are you between 20 and 64 years old, inclusive?",
  "Yes",
  "No",
  "2. Do hearing difficulties interfere with your daily life?",
  "3. Do difficulties with hand movements interfere with your daily life?",
  "4. Have you ever had, or do you currently have, a neurological or psychiatric condition?",
  "Basic Information",
  "Age",
  "years old",
  "Gender",
  "Please select",
  "Male",
  "Female",
  "Please select the highest level of education you have completed.",
  "If you are currently studying, select the highest level you have already completed.",
  "Highest Level of Education Completed",
  "Less than primary school",
  "Primary school",
  "Middle school",
  "High school",
  "Associate degree",
  "Bachelor's degree",
  "Master's degree",
  "Doctoral degree",
  "Other",
  "Prefer not to answer",
  "Headphone Check",
  "In this experiment, you will report the emotions you feel while listening to music. Please wear headphones or earphones to take part.",
  "Once you have put on your headphones or earphones, click [Next] to continue.",
  "Loading audio for volume adjustment.",
  "Volume Adjustment",
  "Click [Start]. When the music begins, adjust your device's volume to a comfortable level.",
  "Start",
  "Music is playing.",
  "Please adjust the volume to a comfortable listening level.",
  "When you have finished adjusting the volume, click [Confirm] to continue.",
  "Confirm",
  "The audio could not be loaded.",
  "Please check your internet connection, then contact the researcher.",
  "Experiment Instructions",
  "In this experiment, you will listen to five-second music clips and report the emotions you feel.",
  "You will complete one listening session of 30 trials. The session is expected to take 30–40 minutes.",
  "There are no right or wrong answers. Please answer honestly based on how you feel.",
  "You will begin with practice trials.",
  "You may complete up to three practice trials. You can choose to proceed to the main experiment before completing all three.",
  "After three practice trials, you will proceed to the main experiment.",
  "Previous",
  "Practice 1/3",
  "When you are ready, click Start Practice.",
  "Start Practice",
  "You have completed 1 practice trial.",
  "You can practice again with a different music clip or begin the main experiment.",
  "You may complete 2 more practice trials.",
  "Practice Again",
  "Begin Main Experiment",
  "Practice 2/3",
  "You have completed 2 practice trials.",
  "You may complete 1 more practice trial.",
  "Practice 3/3",
  "You have completed 3 practice trials.",
  "You have completed all three practice trials.",
  "Click Begin Main Experiment to continue.",
  "Open the survey through a local web server.",
  "If you open the HTML file directly, the browser cannot load the survey files.",
  "Start a local web server in the survey folder, then open the address below.",
  "Enter Emotion Words",
  "Think back to the emotions you felt while listening to the music and enter the emotions, one at a time.",
  "After typing a word, press Enter to add it. You may add as many responses as you wish.",
  "Suggestions will appear as you type. You can also enter words that are not on the list.",
  "To remove an added response, click the x next to the word.",
  "Click [Listen Again] to replay the music once.",
  "Practice Trials",
  "Loading music files.",
  "Please wait.",
  "The music files could not be loaded.",
  "Rate Your Feelings",
  "Think back to the emotions you felt while listening to the music and rate each statement.",
  "For each item, select a number from 1 to 9.",
  "How to Respond",
  "Select one response for each item.",
  "After answering every item, click Submit Responses.",
  "Listen Again",
  "The excerpt could not be replayed.",
  "Please contact the researcher.",
  "1/30",
  "About the Study and Completion",
  "You have answered all the questions.",
  "Thank you for participating.",
  "This study collects emotions experienced while listening to music through words or rating scales and examines differences associated with response format and individual characteristics.",
  "There are no right or wrong answers, and people may experience different emotions.",
  "If you have any questions about the study, please use the contact details below.",
  "Researcher: Hyeonyong Lee",
  "Contact: ben701@kaist.ac.kr",
  "Click the Finish button below to complete the survey.",
  "Confirm survey completion on CloudResearch Connect",
  "Finish",
  "Sending results. Do not close the tab",
  "Submission could not be confirmed.",
  "Please record the session ID below and contact the researcher.",
  "Do not close or refresh this tab.",
  "Do not submit again or close or refresh this tab.",
  "Check your connection.",
  "You may retry after five seconds.",
  "Retry submission",
  "Download results ZIP",
  "Download the ZIP and attach it to an email to ben701@kaist.ac.kr.",
  "Include the session ID above.",
  "Downloading does not confirm online submission.",
  "The results ZIP could not be prepared.",
  "Keep this tab open and contact ben701@kaist.ac.kr with the session ID above.",
  "Your responses have been saved.",
  "Emotions You Felt",
  "Emotion keyword",
  "After typing an emotion keyword, press Enter.",
  "To remove a keyword you have added, click the × next to it.",
  "Entered emotion keywords",
  "Submit Responses (ctrl + Enter)",
  "Submit Responses (cmd + Enter)",
  "×",
  "Matching emotion expressions",
  "No matching emotion expressions.",
  "Show all 2 matching expressions",
  "This expression has already been added.",
  "Emotions added: 2",
  "Remove neutral",
  "Music Familiarity",
  "How familiar was the music you just heard?",
  "Not at all familiar",
  "Very familiar",
  "Please listen carefully to the music.",
  "To what extent does this make you feel...",
  "...Pleasant?",
  "1 very unpleasant",
  "9 very pleasant",
  "...Stimulated?",
  "1 more subdued",
  "9 more stimulated",
  "...Dominant?",
  "1 more submissive",
  "9 more dominant",
  "...Focused?",
  "1 more unfocused",
  "9 more focused",
  "...Certain?",
  "1 very uncertain",
  "9 very certain",
  "...Predictable?",
  "1 more unpredictable",
  "9 more predictable",
  "...Like you're obstructed by something?",
  "1 very unobstructed",
  "9 very obstructed",
  "...Safe?",
  "1 very unsafe",
  "9 very safe",
  "...Identity within a group?",
  "1 lack of group identity",
  "9 strong group identity",
  "...Commitment to a person?",
  "1 lack of commitment to a person",
  "9 strong commitment to a person",
  "5 neutral",
  "Submit Responses",
  "1 Not at all familiar",
  "9 Very familiar"
];


function translationStrings(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(translationStrings);
  if (value && typeof value === "object") return Object.values(value).flatMap(translationStrings);
  return [];
}

function visibleTranslationText(value) {
  return value.replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(?:p|h[1-6]|label|option|fieldset|div|legend)>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#(?:39|x27);/gi, "'")
    .replace(/\s+/g, " ").trim();
}

test("Korean screen definitions preserve approved wording and expanded GMSI in both conditions", async () => {
  // The approved screen hashes include the audio stimulus URLs from the original test fixture.
  const lists = structuredClone(schedule);
  const ids = Array.from({length:33},(_,i)=>String(i+1).padStart(4,"0"));
  for (const list of lists.lists.filter(list=>list.list_number === 1)) {
    list.practice_stimulus_ids = ids.slice(0,3);
    list.main_selection_order = list.main_stimulus_ids = ids.slice(3);
  }
  for (const condition of [0, 1]) {
    const {app, state} = makeApp({language:"kor", condition, skip:false,lists});
    await app.startExperiment();
    const definitions = translationScreenDefinitions(state);
    const hash = createHash("sha256").update(JSON.stringify(definitions)).digest("hex");
    assert.equal(hash, approvedKoreanScreenHashes[condition]);
  }
});

test("English screens, runtime controls and conditional messages contain the approved translations", async () => {
  const actual = [];
  for (const condition of [0, 1]) {
    const {app, state, context} = makeApp({language:"eng", condition, skip:false});
    await app.startExperiment();
    const definitions = translationScreenDefinitions(state);
    assert(!/[가-힣]/.test(JSON.stringify(definitions)));
    const strings = translationStrings(definitions);
    actual.push(...strings);
    for (const text of strings) {
      actual.push(...Array.from(text.matchAll(/aria-label="([^"]+)"/g), match => match[1]));
    }
    if (condition === 0) {
      for (const platform of ["Win32", "MacIntel"]) {
        const dom = createEmotionDom();
        state.display = dom.display;
        context.document.createElement = dom.document.createElement;
        context.navigator = {platform};
        const [listening, response] = app.buildCondition1Trials({audioFiles:["audio/0020.mp3"],phase:"practice"})[1].timeline;
        listening.on_finish({});
        response.on_start(); response.on_load();
        actual.push(dom.node(".jspsych-btn").textContent);
        dom.input.value = "neutral";
        dom.input.fire("input");
        dom.input.fire("keydown", {key:"Enter"});
        response.on_finish({});
      }
    }
  }
  const emotionText = emotionResponseText("eng");
  actual.push(emotionText.list, emotionText.noMatch, emotionText.more(2), emotionText.duplicate,
    emotionText.count(2), emotionText.remove("neutral"), "1/30");

  const normalStartup = startupHarness("eng");
  normalStartup.startup.render(); actual.push(normalStartup.status.textContent);
  normalStartup.startup.fail(sessionId); actual.push(normalStartup.status.textContent);
  const blockedStartup = startupHarness("eng", true, {userAgent:"Mozilla/5.0 (iPhone) Mobile Safari"});
  blockedStartup.startup.render(); actual.push(blockedStartup.status.textContent);
  actual.push(html.match(/<noscript>([\s\S]*?)<\/noscript>/)[1].split(" / ")[1]);
  const guard = html.match(/<script id="local-preview-check">([\s\S]*?)<\/script>/)[1];
  const localDocument = {body:{innerHTML:""}};
  vm.runInNewContext(guard, {location:{protocol:"file:"},document:localDocument,surveyStartup:{language:"eng"}});
  actual.push(localDocument.body.innerHTML);

  for (const mode of ["saved", "unconfirmed", "blocked", "recoveryFailure"]) {
    const {app, state} = makeApp({language:"eng",
      upload: mode === "saved" ? undefined : async () => {
        if (mode === "blocked") return {status:202,json:async () => ({queued:true})};
        throw new TypeError("TEST_NETWORK_FAILURE");
      },
      archive: mode === "recoveryFailure" ? () => {throw new Error("TEST_ZIP_FAILURE");} : createResultsZip
    });
    await app.startExperiment();
    finishRows(state,"eng");
    const pending = app.finishSurveyAndSave();
    actual.push(state.nodes["save-status"].textContent);
    await flush();
    if (mode === "saved") await pending;
    for (const node of Object.values(state.nodes)) actual.push(node.textContent);
  }

  // Exercise the localized replay failure through the actual response handler.
  const {app, state, context} = makeApp({condition:1,language:"eng",skip:false,
    getAudioPlayer:async () => {throw new Error("TEST_REPLAY_FAILURE");}});
  await app.startExperiment();
  const replay = loadReplayResponse(app,state,context,1,"practice");
  replay.button.click();
  const [timerId,timer] = [...state.timers][0];
  state.timers.delete(timerId); await timer.callback();
  actual.push(replay.error.textContent);

  const corpus = actual.map(visibleTranslationText).join(" ");
  for (const expected of approvedEnglishTranslations) {
    assert(corpus.includes(visibleTranslationText(expected)), `Missing approved English text: ${expected}`);
  }
});

test("both toggle values bind translated forms to the same response fields and codes", async () => {
  for (const condition of [0, 1]) {
    const definitions = {};
    for (const language of ["kor", "eng"]) {
      const {app, state} = makeApp({language,condition,skip:false});
      await app.startExperiment();
      definitions[language] = translationScreenDefinitions(state);
    }
    const bindings = language => definitions[language].flatMap(definition =>
      Array.from((definition.html ?? "").matchAll(/<(?:input|select|option)\b[^>]*>/g), match =>
        match[0].replace(/\s+aria-label="[^"]*"/g, "").replace(/\s+/g, " ").trim()));
    assert.deepEqual(bindings("eng"),bindings("kor"));
    const questionBindings = language => definitions[language]
      .filter(definition => definition.questions)
      .map(definition => definition.questions.map(question => ({name:question.name,required:question.required,choices:question.labels.length})));
    assert.deepEqual(questionBindings("eng"),questionBindings("kor"));
  }
});
