import { readFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { listAccounts, stateRoot } from './config.mjs';
import { withKernelFlock } from './flock.mjs';
import { atomicWriteJsonFile } from './outbox.mjs';

const BUNDLED_TAXONOMY = Object.freeze(JSON.parse(readFileSync(new URL('../../assets/topic-domains.v1.json', import.meta.url), 'utf8')));
const INACTIVE_STATES = new Set(['deleted_on_platform', 'superseded', 'superseded_by_republish', 'quarantined_edit_failed', 'private_duplicate', 'rejected']);
const NOTE_ID_RE = /^[a-f0-9]{24}$/;

const CHINESE_DOMAIN_FALLBACK_RULES = {
  medical: [
    ['pediatrics_youth_family', /新生儿|儿童|儿科|宝宝|婴幼儿|川崎病|抽动|性早熟|骨龄|近视防控|OK镜|青少年/i],
    ['womens_perinatal_breast', /妊娠|孕期|产后|备孕|产检|哺乳|乳腺|宫颈|HPV|月经|痛经|多囊|PCOS|围绝经|更年期|盆底|子宫|卵巢/i],
    ['endocrine_renal_urology', /甲状|甲亢|甲减|桥本|优甲乐|垂体|肾上腺|慢性肾|CKD|蛋白尿|血尿|肌酐|肾结石|前列腺|泌尿|尿路感染/i],
    ['digestive_hepato_colorectal', /肠癌|结直肠|肠镜|胃镜|息肉|幽门螺杆菌|反流|胃炎|便秘|腹泻|肠易激|脂肪肝|乙肝|转氨酶|胆红素|胆结石|胰腺|痔疮|肛瘘/i],
    ['neuro_sleep_mental', /卒中|脑梗|脑出血|脑白质|脑动脉瘤|偏头痛|眩晕|耳石症|晕厥|麻木|震颤|帕金森|痴呆|阿尔茨海默|失眠|睡眠|焦虑|抑郁/i],
    ['ortho_rheum_rehab', /红斑狼疮|狼疮|类风湿|强直|风湿|骨质疏松|骨关节炎|半月板|颈椎|腰椎|骨折|关节置换/i],
    ['respiratory_allergy_vaccine', /肺结节|磨玻璃|哮喘|慢阻肺|COPD|咳嗽|支原体|肺炎|流感|打鼾|呼吸暂停|过敏性鼻炎|过敏|疫苗/i],
    ['derm_eye_ent_oral', /医美|光电|湿疹|皮炎|痤疮|玫瑰痤疮|银屑病|脱发|甲癣|灰指甲|带状疱疹|色素痣|干眼|白内障|青光眼|耳聋|耳鸣|中耳炎|鼻窦炎|咽炎|口腔|牙周|智齿|种植牙/i],
    ['cardio_vascular_metabolic', /肥胖|减肥|减重|司美格鲁肽|替尔泊肽|GLP-1|体重|糖尿病|血糖|胰岛素|高血压|血压|血脂|胆固醇|他汀|痛风|尿酸|冠心病|心梗|支架|房颤|早搏|心电图|心衰|血栓|静脉曲张|抗凝/i],
    ['checkup_onco_firstaid_aging', /体检|防癌|肿瘤标志物|贫血|血常规|药箱|急救|烧烫伤|狂犬|破伤风|中暑|食物中毒|登革热|老年|多重用药|麻醉|围术期/i],
  ],
  anthropologist: [
    ['ai_tech_engineering', /\bAI\b|智能体|\bAgent\b|大模型|\bLLM\b|数据科学|编程|代码化|写代码|工作流|算力/i],
    ['mobility_aviation_systems', /航空|民航|飞机|航班|机场|航司|领空|航路|常旅客|明珠|高铁|铁路|铁轨|轨距|新干线|航天|战机/i],
    ['mythology_civilization_history', /神话|山海经|希腊|奥林匹斯|埃及|两河|上古/i],
    ['archaeology_material_anthropology', /考古|物证|沉船|时间胶囊|文物|同位素|地层/i],
    ['language_writing_and_knowledge', /语言|文字|词源|古文字|历法|大学|图书馆/i],
    ['trade_material_and_economic_anthropology', /物种交换|万里迁徙|纺织|丝绸|靛蓝|复式记账|账本|货币|博弈|海洋贸易/i],
    ['cultural_and_medical_anthropology', /检疫|瘟疫|身体|疗愈|洁净|气味|护照|边界|国家内核|国民性|公共卫生/i],
    ['gastronomy_hospitality_culture', /酒店|吃吃喝喝|美食|早茶|法餐|咖啡|精酿|饮食|影院|掼蛋|生活小知识/i],
    ['urban_history_fieldwork', /城市史|日本|东京|京都|温泉|旅行|田野/i],
  ],
  clinician: [
    ['pro_oncology_biomarker_rcts', /肠癌|直肠癌|结肠癌|胃癌|食管|dMMR|错配修复|微卫星|ctDNA|MRD|液体活检|保肛|新辅助|放化疗|泛癌|MCED|多基因风险|PRS|过度诊断|孟德尔随机化/i],
    ['clinical_evidence_ai', /大模型|病理模型|预测模型|人工智能|LLM|RAG|智能体|数据泄漏|捷径学习|校准曲线|倾向性评分|永生时间|目标试验模拟|对撞偏倚|非劣效|交互作用|提前终止|信息删失/i],
    ['pro_ckm_perioperative_consult', /围术期|误吸|胃窦超声|酮症|列净|SGLT2|护心|护肾|FLOW|脂肪肝炎|MASH|瘦体重|脂蛋白|ApoB|甘油三酯|胆固醇|心衰|HFpEF|四联|赢率|滑动标尺|肠内|肠外|菌血症|降钙素原|青霉素过敏/i],
    ['pro_endocrine_hormone_consult', /甲功|甲亢|甲减|生物素|低T3|妊娠|甲状腺|原醛|醛固酮|肾上腺|皮质醇|激素|动态血糖|黎明现象|代谢记忆|低钠|骨质疏松|双膦酸盐|多囊|PCOS|绝经/i],
  ],
};

export async function readJsonFileSafe(filePath, fallback = null) {
  if (!filePath) return fallback;
  try { return JSON.parse(await fsp.readFile(filePath, 'utf8')); } catch { return fallback; }
}

export function resolveAccountIdentity(accountInput, boundAccounts = listAccounts(), { accountsConfig = null } = {}) {
  const raw = String(accountInput || '').trim();
  const cfgMap = accountsConfig && typeof accountsConfig === 'object' ? (accountsConfig.accounts || accountsConfig) : {};
  let mappedAlias = raw, canonicalId = raw;
  if (cfgMap[raw] && typeof cfgMap[raw] === 'object') {
    mappedAlias = String(cfgMap[raw]?.platforms?.xiaohongshu?.account_alias || cfgMap[raw]?.alias || raw).trim();
  } else {
    for (const [cid, entry] of Object.entries(cfgMap)) {
      const a = String(entry?.platforms?.xiaohongshu?.account_alias || entry?.alias || '').trim();
      if (a && a === raw) { canonicalId = cid; mappedAlias = a; break; }
    }
  }
  const bound = boundAccounts.find((a) => a.alias === raw) || boundAccounts.find((a) => a.alias === mappedAlias)
    || boundAccounts.find((a) => a.alias === canonicalId) || boundAccounts.find((a) => a.accountId && (a.accountId === raw || a.accountId === canonicalId)) || null;
  return { accountId: bound?.accountId || canonicalId, alias: bound?.alias || mappedAlias || canonicalId, userId: bound?.userId || '', profile: bound?.profile || '', bound };
}

export function inferDomainFromChineseHint(accountIdOrAlias, noteTitle, legacyCollectionName = '') {
  const key = String(accountIdOrAlias || '').trim().toLowerCase();
  const rules = CHINESE_DOMAIN_FALLBACK_RULES[key]
    || (key.includes('clinician') ? CHINESE_DOMAIN_FALLBACK_RULES.clinician
      : (key.includes('anthropolog') || key.includes('humanities')) ? CHINESE_DOMAIN_FALLBACK_RULES.anthropologist
      : key.includes('med') ? CHINESE_DOMAIN_FALLBACK_RULES.medical
      : [...CHINESE_DOMAIN_FALLBACK_RULES.medical, ...CHINESE_DOMAIN_FALLBACK_RULES.anthropologist, ...CHINESE_DOMAIN_FALLBACK_RULES.clinician]);
  const combined = `${String(noteTitle || '')} ${String(legacyCollectionName || '')}`.trim();
  if (!combined) return null;
  return rules.find(([, re]) => re.test(combined))?.[0] || null;
}

export async function loadTaxonomyForAccount(accountId, alias, { taxonomyPath = null } = {}) {
  const explicit = taxonomyPath || process.env.XHS_OPS_TAXONOMY_FILE || null;
  const doc = explicit ? await readJsonFileSafe(path.resolve(explicit), BUNDLED_TAXONOMY) : BUNDLED_TAXONOMY;
  const domains = (doc?.domains || [])
    .filter((d) => d.account_id === accountId || d.account_alias === alias || d.account_id === alias)
    .sort((a, b) => Number(a.xhs_board_order || 99) - Number(b.xhs_board_order || 99));
  const domainById = new Map(domains.map((d) => [d.domain_id, d]));
  const topicToDomain = new Map();
  for (const d of domains) for (const t of (d.topics || [])) topicToDomain.set(String(t).trim(), d.domain_id);
  const allTopicsDesc = [...topicToDomain.keys()].sort((a, b) => b.length - a.length);
  const inferDomainFromTopicOrSeries = (topicId, seriesId) => {
    const tid = String(topicId || '').trim(), sid = String(seriesId || '').trim();
    if (tid && topicToDomain.has(tid)) return topicToDomain.get(tid);
    if (sid && topicToDomain.has(sid)) return topicToDomain.get(sid);
    for (const cand of [tid, sid]) {
      if (!cand) continue;
      const hit = allTopicsDesc.find((rt) => cand === rt || cand.startsWith(`${rt}_`));
      if (hit) return topicToDomain.get(hit);
    }
    return null;
  };
  return { domains, domainById, inferDomainFromTopicOrSeries };
}

export async function collectEligibleDomainNotes({ accountId, alias, tax, controller = null, ledgerPath = null, stateDir = null, liveCollectionsWithNotes = [] }) {
  const resolvedState = stateDir || process.env.OPL_STATE_DIR || path.join(os.homedir(), '.opl', 'autocast-state');
  const ledDoc = await readJsonFileSafe(ledgerPath ? path.resolve(ledgerPath) : path.join(resolvedState, 'ledgers', accountId, 'content_ledger.json'), { rows: [] });
  const rowsChrono = Array.isArray(ledDoc?.rows) ? ledDoc.rows : [];
  const excludedNoteIds = new Set(), activeIds = new Set();
  for (const r of rowsChrono) {
    const nid = String(r?.note_id || '').trim().toLowerCase();
    if (!NOTE_ID_RE.test(nid)) continue;
    const isDead = String(r.series_id || '').trim().endsWith('_personal_archive') || Boolean(r.replaced_by_note_id)
      || INACTIVE_STATES.has(String(r.status || '')) || INACTIVE_STATES.has(String(r.platform_note_status || '')) || INACTIVE_STATES.has(String(r.live_edit_terminal_state || ''));
    if (isDead) { if (!activeIds.has(nid)) excludedNoteIds.add(nid); }
    else { activeIds.add(nid); excludedNoteIds.delete(nid); }
  }
  const noteToDomain = new Map(), noteMeta = new Map();
  const addNote = (nid, dom, seriesId, title, publishedAt, source) => {
    if (!dom || !tax.domainById.has(dom) || noteToDomain.has(nid)) return;
    noteToDomain.set(nid, dom);
    noteMeta.set(nid, { noteId: nid, domainId: dom, seriesId, title, publishedAt, source });
  };
  for (const r of [...rowsChrono].reverse()) {
    const nid = String(r?.note_id || '').trim().toLowerCase();
    if (!NOTE_ID_RE.test(nid) || excludedNoteIds.has(nid) || noteToDomain.has(nid)) continue;
    const sid = String(r.series_id || '').trim();
    const dom = tax.inferDomainFromTopicOrSeries(r.topic_id, sid) || inferDomainFromChineseHint(accountId, r.title, String(r.series || r.series_display_name || '').trim());
    addNote(nid, dom, sid, String(r.title || '').trim(), String(r.published_at || r.created_at || ''), 'ledger');
  }
  if (controller) try {
    for (const it of (controller.catalog({ account: alias, limit: 1000 })?.notes || [])) {
      const nid = String(it?.note_id || it?.noteId || '').trim().toLowerCase();
      if (!NOTE_ID_RE.test(nid) || excludedNoteIds.has(nid) || noteToDomain.has(nid) || it.maintenance_status === 'superseded') continue;
      const sid = String(it.series_id || it.seriesId || '').trim();
      if (sid.endsWith('_personal_archive')) { excludedNoteIds.add(nid); continue; }
      addNote(nid, tax.inferDomainFromTopicOrSeries('', sid) || inferDomainFromChineseHint(accountId, it.title, sid), sid, String(it.title || '').trim(), String(it.published_at || ''), 'steward_catalog');
    }
  } catch {}
  const fallbackMatchedLiveNotes = [], unmappedLiveNotes = [];
  for (const col of (liveCollectionsWithNotes || [])) {
    const byId = new Map((Array.isArray(col?.items) ? col.items : []).map((x) => [String(x.id || '').trim().toLowerCase(), x]));
    for (const raw of (col?.noteIds || [])) {
      const nid = String(raw || '').trim().toLowerCase();
      if (!NOTE_ID_RE.test(nid) || excludedNoteIds.has(nid) || noteToDomain.has(nid)) continue;
      const nTitle = String(byId.get(nid)?.title || '').trim();
      const dom = inferDomainFromChineseHint(accountId, nTitle, col.name);
      if (dom && tax.domainById.has(dom)) {
        addNote(nid, dom, 'legacy_collection_fallback', nTitle, '', `live_collection:${col.name}`);
        fallbackMatchedLiveNotes.push({ noteId: nid, title: nTitle, fromCollectionId: col.id, mappedDomainId: dom });
      } else unmappedLiveNotes.push({ noteId: nid, title: nTitle, fromCollectionId: col.id });
    }
  }
  const byDomain = new Map(tax.domains.map((d) => [d.domain_id, []]));
  for (const [nid, dom] of noteToDomain.entries()) byDomain.get(dom).push(noteMeta.get(nid));
  return { byDomain, noteToDomain, excludedNoteIds, fallbackMatchedLiveNotes, unmappedLiveNotes };
}

const normNid = (v) => String(v || '').trim().toLowerCase();
const stateFilePath = (alias, explicit) => explicit ? path.resolve(explicit) : path.join(stateRoot(), 'taxonomy-state', `${alias}-collections.json`);

export async function runCollectionSyncForAccount(controller, accountInput, options = {}) {
  const ident = resolveAccountIdentity(accountInput);
  if (!ident.bound && !options.dryRun) return { accountId: ident.accountId, alias: ident.alias, ok: false, skipped: `No bound account in rednote-steward for ${ident.alias}` };
  const lockPath = path.join(stateRoot(), 'locks', `collection-sync-${ident.alias.replace(/[^A-Za-z0-9_.-]/g, '_')}.flock`);
  return withKernelFlock(lockPath, { nonBlocking: false, timeoutMs: 30_000, ownerTag: `collection_sync:${ident.alias}` }, async () => {
    const tax = await loadTaxonomyForAccount(ident.accountId, ident.alias, { taxonomyPath: options.taxonomyPath });
    const statePath = stateFilePath(ident.alias, options.stateFile);
    const stateDoc = (await readJsonFileSafe(statePath, null)) || { schema: 'rednote.collection_sync.state.v1', account_id: ident.accountId, alias: ident.alias, uid: ident.userId, updated_at: '', domain_collections: {}, assigned_notes: {}, deleted_legacy_collections: [] };
    stateDoc.domain_collections ||= {}; stateDoc.assigned_notes ||= {}; stateDoc.deleted_legacy_collections ||= [];
    const saveState = async () => { stateDoc.updated_at = new Date().toISOString(); await atomicWriteJsonFile(statePath, stateDoc); };
    const assignNote = normNid(options.assignNote), seriesId = String(options.seriesId || '').trim(), domainIdOpt = String(options.domainId || '').trim();
    const batchSize = Math.max(1, Math.min(50, Number(options.batchSize) || 20)), delayMs = Math.max(200, Number(options.delayMs) || 550);
    const maxNotes = Math.max(1, Number(options.maxNotes) || 5000), windowMode = options.window || 'background';
    const collect = (live = []) => collectEligibleDomainNotes({ accountId: ident.accountId, alias: ident.alias, tax, controller, ledgerPath: options.ledgerPath, stateDir: options.stateDir, liveCollectionsWithNotes: live });
    const pickDomain = (desired) => domainIdOpt || desired.noteToDomain.get(assignNote) || tax.inferDomainFromTopicOrSeries('', seriesId) || inferDomainFromChineseHint(ident.accountId, options.noteTitle || '', seriesId);

    if (options.dryRun) {
      const desired = await collect();
      return { ok: true, kind: 'collection_sync', dryRun: true, accountId: ident.accountId, alias: ident.alias, domainCount: tax.domains.length, eligibleNotes: desired.noteToDomain.size, ...(assignNote ? { assignNote, mappedDomain: pickDomain(desired) } : {}) };
    }
    if (options.status && !options.ensureCollections && !options.migrateAndBackfill && !options.pruneEmptyLegacy && !assignNote) {
      const liveCols = (await controller.collectionsList(ident.alias, { withNotes: Boolean(options.withNotes), window: windowMode }))?.collections || [];
      const desired = await collect(options.withNotes ? liveCols : []);
      return { ok: true, kind: 'collection_sync', accountId: ident.accountId, alias: ident.alias, liveCollectionCount: liveCols.length, collections: liveCols, trackedAssignedNotes: Object.keys(stateDoc.assigned_notes).length, totalDesiredEligibleNotes: desired.noteToDomain.size };
    }
    if (assignNote && options.ifUnassigned) {
      const qDom = domainIdOpt || tax.inferDomainFromTopicOrSeries('', seriesId);
      const qRec = qDom ? stateDoc.domain_collections[qDom] : null;
      if (qRec?.collection_id && stateDoc.assigned_notes[assignNote] === qRec.collection_id) {
        return { ok: true, kind: 'collection_sync', accountId: ident.accountId, alias: ident.alias, alreadyAssigned: true, assignedNote: assignNote, domainId: qDom, collectionId: qRec.collection_id };
      }
    }
    if (options.ensureCollections || options.migrateAndBackfill || (assignNote && tax.domains.some((d) => !stateDoc.domain_collections[d.domain_id]?.collection_id))) {
      const ensuredRes = await controller.collectionsEnsure(ident.alias, {
        specs: tax.domains.map((d) => ({
          key: d.domain_id, domainId: d.domain_id, collectionId: stateDoc.domain_collections[d.domain_id]?.collection_id || '',
          legacyCollectionId: String(d.xhs_legacy_collection_id || '').trim(), title: String(d.xhs_collection_title || d.xhs_board_title).trim(),
          desc: String(d.xhs_collection_desc || '').trim(), order: Number(d.xhs_board_order || 99),
        })),
        window: windowMode,
      });
      for (const item of (ensuredRes?.ensured || [])) {
        const d = tax.domains.find((x) => x.domain_id === item.key || x.xhs_collection_title === item.title);
        if (d && item.collectionId) stateDoc.domain_collections[d.domain_id] = { ...(stateDoc.domain_collections[d.domain_id] || {}), domain_id: d.domain_id, collection_id: item.collectionId, xhs_board_order: d.xhs_board_order, xhs_collection_title: d.xhs_collection_title, xhs_collection_desc: d.xhs_collection_desc, xhs_legacy_collection_id: d.xhs_legacy_collection_id || '' };
      }
      await saveState();
    }
    if (assignNote) {
      const desired = await collect();
      if (desired.excludedNoteIds.has(assignNote)) return { ok: true, kind: 'collection_sync', accountId: ident.accountId, skippedExcluded: true, noteId: assignNote };
      const domId = pickDomain(desired), cRec = domId ? stateDoc.domain_collections[domId] : null;
      if (!cRec?.collection_id) return { ok: false, kind: 'collection_sync', accountId: ident.accountId, noteId: assignNote, error: `No mapped domain collection for note=${assignNote} series=${seriesId} domain=${domainIdOpt}` };
      const prevCid = stateDoc.assigned_notes[assignNote];
      if (prevCid && prevCid !== 'unavailable_on_platform' && prevCid !== cRec.collection_id) await controller.collectionsRemove(ident.alias, { collection: prevCid, notes: [assignNote], window: windowMode }).catch(() => {});
      const assignRes = await controller.collectionsAssign(ident.alias, { collection: cRec.collection_id, notes: [assignNote], window: windowMode });
      if ((assignRes?.assigned || []).includes(assignNote)) { stateDoc.assigned_notes[assignNote] = cRec.collection_id; await saveState(); }
      return { ok: assignRes?.ok !== false, kind: 'collection_sync', accountId: ident.accountId, alias: ident.alias, assignedNote: assignNote, domainId: domId, collectionId: cRec.collection_id, collectionTitle: cRec.xhs_collection_title, rateLimited: assignRes?.rateLimited || null };
    }
    let removedCount = 0, addedCount = 0, deletedLegacy = [], rateLimited = null;
    const targetCidToDomain = new Map(tax.domains.map((d) => [stateDoc.domain_collections[d.domain_id]?.collection_id, d.domain_id]).filter(([cid]) => cid));
    if (options.migrateAndBackfill) {
      const liveCols = (await controller.collectionsList(ident.alias, { withNotes: true, window: windowMode }))?.collections || [];
      const desired = await collect(liveCols);
      const unmapped = new Set(desired.unmappedLiveNotes.map((u) => u.noteId));
      const removePlan = [];
      for (const c of liveCols) {
        const cid = String(c.id || '').trim(), ids = (c.noteIds || []).map(normNid).filter(Boolean);
        if (!cid || !ids.length) continue;
        if (!targetCidToDomain.has(cid)) {
          if (Number(c.paid || 0) === 1) continue;
          const evac = ids.filter((nid) => !unmapped.has(nid));
          if (evac.length) removePlan.push({ collection: cid, notes: evac });
        } else {
          const dom = targetCidToDomain.get(cid);
          const bad = ids.filter((nid) => desired.excludedNoteIds.has(nid) || (desired.noteToDomain.get(nid) && desired.noteToDomain.get(nid) !== dom));
          if (bad.length) removePlan.push({ collection: cid, notes: bad });
        }
      }
      const removedByCol = new Map();
      if (removePlan.length) {
        const remRes = await controller.collectionsRemove(ident.alias, { plan: removePlan, batchSize, delayMs, window: windowMode });
        for (const step of (remRes?.results || [])) {
          const rl = (step.removed || []).map((x) => String(x).toLowerCase());
          removedCount += rl.length; removedByCol.set(step.collectionId, new Set(rl));
        }
        rateLimited = remRes?.rateLimited || null;
      }
      const currentInTarget = new Map(), locked = new Set();
      for (const c of liveCols) {
        const cid = String(c.id || '').trim(), remSet = removedByCol.get(cid) || new Set();
        const rem = (c.noteIds || []).map(normNid).filter((nid) => nid && !remSet.has(nid));
        if (targetCidToDomain.has(cid)) { currentInTarget.set(cid, new Set(rem)); for (const nid of rem) stateDoc.assigned_notes[nid] = cid; }
        else for (const nid of rem) locked.add(nid);
      }
      if (!rateLimited) {
        const assignPlan = [];
        let budget = maxNotes;
        for (const d of tax.domains) {
          if (budget <= 0) break;
          const cid = stateDoc.domain_collections[d.domain_id]?.collection_id;
          if (!cid) continue;
          const already = currentInTarget.get(cid) || new Set();
          const missing = [...(desired.byDomain.get(d.domain_id) || [])].reverse().filter((n) => !already.has(n.noteId) && !locked.has(n.noteId)).map((n) => n.noteId).slice(0, budget);
          if (missing.length) { assignPlan.push({ collection: cid, notes: missing }); budget -= missing.length; }
        }
        if (assignPlan.length) {
          const addRes = await controller.collectionsAssign(ident.alias, { plan: assignPlan, batchSize, delayMs, window: windowMode });
          for (const step of (addRes?.results || [])) for (const nid of (step.assigned || [])) { stateDoc.assigned_notes[String(nid).toLowerCase()] = step.collectionId; addedCount += 1; }
          rateLimited = addRes?.rateLimited || null;
        }
      }
      await saveState();
    }
    if (options.pruneEmptyLegacy && !rateLimited) {
      const unlisted = ((await controller.collectionsList(ident.alias, { window: windowMode }))?.collections || []).filter((c) => !targetCidToDomain.has(c.id) && Number(c.paid || 0) !== 1);
      if (unlisted.length) deletedLegacy = (await controller.collectionsDelete(ident.alias, { collections: unlisted.map((c) => c.id), window: windowMode }))?.deleted || [];
    }
    const finalCols = (await controller.collectionsList(ident.alias, { window: windowMode }))?.collections || [];
    await saveState();
    return { ok: !rateLimited, kind: 'collection_sync', accountId: ident.accountId, alias: ident.alias, removedCount, addedCount, deletedLegacyCount: deletedLegacy.length, rateLimited, collectionsCount: finalCols.length };
  });
}

export async function runCollectionSync(controller, options = {}) {
  const raw = String(options.account || 'all').trim();
  const targets = raw === 'all' ? listAccounts().map((a) => a.alias) : raw.split(',').map((s) => s.trim()).filter(Boolean);
  const runOnce = async () => {
    const results = [];
    for (const t of targets) results.push(await runCollectionSyncForAccount(controller, t, options));
    return { ok: results.every((r) => r.ok !== false), kind: 'collection_sync', results };
  };
  if (!options.continuous) return runOnce();
  let last = null;
  for (let i = 0; i < Number(options.maxCycles || 50); i += 1) {
    last = await runOnce();
    const hitRate = last.results.some((r) => r.rateLimited);
    if (!hitRate && !last.results.some((r) => Number(r.addedCount || 0) > 0 || Number(r.removedCount || 0) > 0)) break;
    await new Promise((r) => setTimeout(r, hitRate ? 180_000 : 12_000));
  }
  return last;
}
