function toggleCloudBar() {
  const wrapper = document.getElementById("fixed-header-wrapper");
  wrapper.classList.remove("scroll-tucked");
  showTopPanel = true;
  document.getElementById("cloud-bar").classList.toggle("section-collapsed");
  if (typeof updateHeaderLayoutAndSpacer === "function") updateHeaderLayoutAndSpacer();
}

function setCloudStatus(text, color) {
  const el = document.getElementById("cloud-status");
  if (el) {
    el.textContent = text;
    el.style.color = color;
  }
}

function saveSheetUrl() {
  appState.sheetUrl = document.getElementById("gsheet-url-input").value.trim();
  saveToLocalStorage();
  if (appState.sheetUrl) {
    document.getElementById("cloud-bar").classList.add("section-collapsed");
    if (typeof updateHeaderLayoutAndSpacer === "function") updateHeaderLayoutAndSpacer();
    syncFromGoogleSheet(true);
  }
}

// ============================================================================
// MOTOR UNIFICADO DE AUTOGUARDADO Y COLA PERSISTENTE (SIN CHOQUES NI PÉRDIDAS)
// ============================================================================
const SYNC_QUEUE_STORAGE_KEY = "planificador_cloud_sync_queue_v1";
let cloudSyncQueue = [];
let cloudSyncInFlight = false;
let cloudSyncRetryTimer = null;
let cloudSyncFlushPromise = null;
let autoSaveRoutineTimer = null;
let autoSaveClientTimer = null;

function loadCloudSyncQueue() {
  try {
    const raw = localStorage.getItem(SYNC_QUEUE_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    cloudSyncQueue = Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    cloudSyncQueue = [];
  }
  return cloudSyncQueue;
}

function persistCloudSyncQueue() {
  try {
    localStorage.setItem(SYNC_QUEUE_STORAGE_KEY, JSON.stringify(cloudSyncQueue));
  } catch (e) {}
}

function getPendingCloudSyncCount() {
  return cloudSyncQueue.length;
}

function deriveCloudSyncKey(payload) {
  if (!payload || !payload.action) return "misc_" + Date.now();
  const a = payload.action;
  if (a === "savePresencialRecord" && payload.record?.id) return `pres_rec:${payload.record.id}`;
  if (a === "deletePresencialRecord" && payload.id) return `pres_rec:${payload.id}`;
  if (a === "savePresencialGroup" && payload.group?.id) return `pres_grp:${payload.group.id}`;
  if (a === "deletePresencialGroup" && payload.id) return `pres_grp:${payload.id}`;
  if (a === "saveRoutine" && payload.routine?.id) return `routine:${payload.routine.id}`;
  if (a === "deleteRoutine" && payload.id) return `routine:${payload.id}`;
  if (a === "saveClient" && payload.client?.id) return `client:${payload.client.id}`;
  if (a === "deleteClient" && payload.id) return `client:${payload.id}`;
  if (a === "addExercise" && payload.exercise?.id) return `exercise:${payload.exercise.id}`;
  if (a === "deleteExercise" && payload.id) return `exercise:${payload.id}`;
  return `${a}:${payload.id || Date.now()}`;
}

function enqueueCloudSync(payload, explicitKey = "") {
  if (typeof saveToLocalStorage === "function") saveToLocalStorage(true);
  if (!appState.sheetUrl || !payload || !payload.action) return Promise.resolve(false);

  const key = explicitKey || deriveCloudSyncKey(payload);
  const snapshot = JSON.parse(JSON.stringify(payload));

  const startIdx = cloudSyncInFlight ? 1 : 0;
  const existingIdx = cloudSyncQueue.findIndex((item, idx) => idx >= startIdx && item.key === key);
  if (existingIdx !== -1) {
    cloudSyncQueue[existingIdx].payload = snapshot;
    cloudSyncQueue[existingIdx].ts = Date.now();
  } else {
    cloudSyncQueue.push({ key, payload: snapshot, ts: Date.now() });
  }

  persistCloudSyncQueue();
  clearTimeout(cloudSyncRetryTimer);
  return flushCloudSyncQueue();
}

async function flushCloudSyncQueue(pinOverride = "") {
  if (!appState.sheetUrl) return false;
  if (cloudSyncInFlight && cloudSyncFlushPromise) return cloudSyncFlushPromise;
  if (cloudSyncQueue.length === 0) return true;

  const pinToUse = String(pinOverride || (typeof currentSession !== "undefined" && currentSession.coachPin) || "").trim();
  if (!pinToUse) return false;

  cloudSyncInFlight = true;
  clearTimeout(cloudSyncRetryTimer);

  cloudSyncFlushPromise = (async () => {
    let hadError = false;

    while (cloudSyncQueue.length > 0) {
      const currentItem = cloudSyncQueue[0];
      const remaining = cloudSyncQueue.length;
      setCloudStatus(remaining > 1 ? `Guardando (${remaining})...` : "Guardando...", "var(--accent)");

      try {
        const res = await fetch(appState.sheetUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(Object.assign({}, currentItem.payload, { pin: pinToUse }))
        });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();

        if (data && data.status === "ok") {
          cloudSyncQueue.shift();
          persistCloudSyncQueue();
        } else {
          hadError = true;
          setCloudStatus("Error al guardar (reintento)", "var(--series-red)");
          break;
        }
      } catch (err) {
        hadError = true;
        setCloudStatus(`Guardado local (${cloudSyncQueue.length} pend.)`, "var(--series-yellow)");
        break;
      }
    }

    cloudSyncInFlight = false;
    cloudSyncFlushPromise = null;

    if (cloudSyncQueue.length === 0) {
      setCloudStatus("Todo guardado ✓", "var(--series-green)");
      return true;
    }

    if (hadError) {
      clearTimeout(cloudSyncRetryTimer);
      cloudSyncRetryTimer = setTimeout(() => {
        if (navigator.onLine !== false) flushCloudSyncQueue();
      }, 5000);
    }
    return false;
  })();

  return cloudSyncFlushPromise;
}

function commitActiveRoutineAutoSave() {
  clearTimeout(autoSaveRoutineTimer);
  autoSaveRoutineTimer = null;

  const activeId = appState?.meta?.activeRoutineId;
  if (!activeId || !Array.isArray(appState.routines)) return;
  const target = appState.routines.find(r => r.id === activeId);
  if (!target) return;

  if (typeof composeMetadataTagsIntoNotes === "function") composeMetadataTagsIntoNotes();
  target.clientName = appState.meta.clientName || target.clientName || "";
  target.split = appState.meta.splitType || target.split;
  target.phase = appState.meta.nasmPhase || target.phase || "3";
  target.goal = appState.meta.clientGoal || "";
  target.notes = appState.meta.clientNotes || "";
  target.updatedAt = new Date().toLocaleDateString();
  target.days = JSON.parse(JSON.stringify(appState.days || []));

  enqueueCloudSync({ action: "saveRoutine", routine: target }, `routine:${target.id}`);
}

function scheduleAutoSaveRoutine(immediate = false) {
  if (typeof saveToLocalStorage === "function") saveToLocalStorage(immediate);
  const activeId = appState?.meta?.activeRoutineId;
  if (!activeId || !(appState.routines || []).some(r => r.id === activeId)) return;

  if (immediate) {
    commitActiveRoutineAutoSave();
    return;
  }

  clearTimeout(autoSaveRoutineTimer);
  setCloudStatus("Cambios pendientes...", "var(--series-yellow)");
  autoSaveRoutineTimer = setTimeout(commitActiveRoutineAutoSave, 900);
}

function commitActiveClientAutoSave() {
  clearTimeout(autoSaveClientTimer);
  autoSaveClientTimer = null;

  const clientId = appState?.meta?.clientId;
  if (!clientId || !Array.isArray(appState.clients)) return;
  const target = appState.clients.find(c => c.id === clientId);
  if (!target) return;

  const cleanName = String(appState.meta.clientName || "").trim();
  if (!cleanName) return;

  if (typeof composeMetadataTagsIntoNotes === "function") composeMetadataTagsIntoNotes();
  target.name = cleanName;
  target.coachName = appState.meta.coachName || "";
  target.goal = appState.meta.clientGoal || "";
  target.split = appState.meta.splitType || "Full Body 3 Dias";
  target.phase = appState.meta.nasmPhase || "3";
  target.notes = appState.meta.clientNotes || "";
  target.updatedAt = new Date().toLocaleDateString();

  enqueueCloudSync({ action: "saveClient", client: target }, `client:${target.id}`);
}

function scheduleAutoSaveClient(immediate = false) {
  if (typeof saveToLocalStorage === "function") saveToLocalStorage(immediate);
  const clientId = appState?.meta?.clientId;
  if (!clientId || !(appState.clients || []).some(c => c.id === clientId)) return;

  if (immediate) {
    commitActiveClientAutoSave();
    return;
  }

  clearTimeout(autoSaveClientTimer);
  setCloudStatus("Cambios pendientes...", "var(--series-yellow)");
  autoSaveClientTimer = setTimeout(commitActiveClientAutoSave, 900);
}

function flushPendingAutoSavesNow() {
  if (autoSaveRoutineTimer) commitActiveRoutineAutoSave();
  if (autoSaveClientTimer) commitActiveClientAutoSave();
  if (typeof flushPendingPresencialNotes === "function") flushPendingPresencialNotes();
  if (typeof saveToLocalStorage === "function") saveToLocalStorage(true);
}

loadCloudSyncQueue();

window.addEventListener("online", () => {
  if (cloudSyncQueue.length > 0) flushCloudSyncQueue();
});

window.addEventListener("pagehide", () => {
  flushPendingAutoSavesNow();
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    flushPendingAutoSavesNow();
  } else if (cloudSyncQueue.length > 0) {
    flushCloudSyncQueue();
  }
});

async function syncFromGoogleSheet(showAlert) {
  if (!appState.sheetUrl || !currentSession || currentSession.role !== "coach" || !currentSession.coachPin) return;

  flushPendingAutoSavesNow();
  if (cloudSyncQueue.length > 0) {
    const flushed = await flushCloudSyncQueue(currentSession.coachPin);
    if (!flushed) {
      if (showAlert) alert("Hay cambios locales pendientes de envío. Se sincronizarán al recuperar conexión sin perder tus modificaciones.");
      return;
    }
  }

  setCloudStatus("Sincronizando...", "var(--accent)");
  try {
    const res = await fetch(appState.sheetUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "loginCoach", pin: currentSession.coachPin })
    });
    const data = await res.json();
    if (data.status === "ok") {
      if (cloudSyncQueue.length > 0) {
        flushCloudSyncQueue(currentSession.coachPin);
        return;
      }

      appState.exercises = data.exercises || [];
      appState.routines = data.routines || [];
      appState.clients = data.clients || [];
      appState.presencialesGrupos = data.presencialesGrupos || [];
      appState.presencialesRegistros = data.presencialesRegistros || [];

      if (typeof normalizarYDepurarRegistros === "function") normalizarYDepurarRegistros();
      if (appState.days.length === 0 && appState.routines.length > 0) {
        appState.days = JSON.parse(JSON.stringify(appState.routines[0].days));
        appState.meta.activeRoutineId = appState.routines[0].id;
      }

      saveToLocalStorage(true);
      populateDropdowns(appState.meta.activeRoutineId || "");
      renderAll();

      const viewPres = document.getElementById("coach-presenciales-view");
      if (typeof renderPresencialesModule === "function" && viewPres && !viewPres.classList.contains("section-collapsed")) {
        renderPresencialesModule();
      }
      setCloudStatus("Todo guardado ✓", "var(--series-green)");
      if (showAlert) alert("Datos sincronizados correctamente con Google Sheets.");
    } else if (showAlert) {
      alert(data.message || "Error de autenticacion con Google Sheets.");
    }
  } catch (err) {
    console.error(err);
    setCloudStatus("Modo Local (Sin red)", "var(--series-yellow)");
    if (showAlert) alert("No se pudo conectar con Google Sheets.");
  }
}

async function sendToGoogleSheet(payload) {
  return enqueueCloudSync(payload);
}

function populateDropdowns(selectedRoutineId = "") {
  const cliSel = document.getElementById("client-select");
  if (cliSel) {
    cliSel.innerHTML = `<option value="">-- Seleccionar Cliente (${appState.clients.length}) --</option>` +
      appState.clients.map(c =>
        `<option value="${c.id}" ${c.id === appState.meta.clientId ? "selected" : ""}>${escapeHtml(c.name)}</option>`
      ).join("");
  }

  const rutSel = document.getElementById("preset-routine-select");
  if (rutSel) {
    rutSel.innerHTML = `<option value="">-- Seleccionar Rutina (${appState.routines.length}) --</option>` +
      appState.routines.map(r => {
        const cleanName = String(r.name || "").replace(/[^\w\sáéíóúÁÉÍÓÚñÑ.,()-]/g, "").trim();
        return `<option value="${r.id}" ${r.id === selectedRoutineId ? "selected" : ""}>${escapeHtml(cleanName)} ${r.clientName ? "(" + escapeHtml(r.clientName) + ")" : ""}</option>`;
      }).join("");
  }
}

function loadSelectedClient() {
  const id = document.getElementById("client-select").value;
  if (!id) return;
  const c = appState.clients.find(x => x.id === id);
  if (!c) return;

  appState.meta.clientId = c.id;
  appState.meta.clientName = c.name;
  appState.meta.coachName = c.coachName || appState.meta.coachName;
  appState.meta.clientGoal = c.goal || "";
  appState.meta.splitType = c.split || "Full Body 3 Dias";
  appState.meta.nasmPhase = c.phase || "3";
  appState.meta.clientNotes = c.notes || "";

  const clientNameLower = String(c.name || "").trim().toLowerCase();
  const matchingRoutine = (appState.routines || []).find(
    r => String(r.clientName || "").trim().toLowerCase() === clientNameLower
  );

  if (matchingRoutine?.days?.length > 0) {
    appState.days = JSON.parse(JSON.stringify(matchingRoutine.days));
    appState.activeDayIndex = 0;
    appState.meta.activeRoutineId = matchingRoutine.id;
    if (matchingRoutine.phase) appState.meta.nasmPhase = matchingRoutine.phase;
    if (matchingRoutine.split) appState.meta.splitType = matchingRoutine.split;
    if (matchingRoutine.goal) appState.meta.clientGoal = matchingRoutine.goal;
    populateDropdowns(matchingRoutine.id);
  } else {
    appState.meta.activeRoutineId = "";
    populateDropdowns("");
  }
  if (typeof genConfig !== "undefined") {
    genConfig.phase = appState.meta.nasmPhase;
    if (typeof syncGenPrescriptionFromPhaseAndMethod === "function") syncGenPrescriptionFromPhaseAndMethod();
  }
  syncMetaInputs();
  updateNASMAssistant();
  renderAll();
}

function loadPresetRoutine() {
  const id = document.getElementById("preset-routine-select").value;
  if (!id) return;
  const r = appState.routines.find(x => x.id === id);
  if (!r) return;

  if (r.clientName) {
    appState.meta.clientName = r.clientName;
    const matchedClient = (appState.clients || []).find(
      c => String(c.name || "").trim().toLowerCase() === String(r.clientName).trim().toLowerCase()
    );
    if (matchedClient) {
      appState.meta.clientId = matchedClient.id;
      appState.meta.clientNotes = matchedClient.notes || r.notes || "";
      appState.meta.coachName = matchedClient.coachName || appState.meta.coachName;
    } else {
      appState.meta.clientId = "";
      appState.meta.clientNotes = r.notes || "";
    }
  } else {
    appState.meta.clientNotes = r.notes || appState.meta.clientNotes;
  }

  appState.meta.splitType = r.split || appState.meta.splitType;
  appState.meta.nasmPhase = r.phase || "3";
  appState.meta.clientGoal = r.goal || "";
  appState.days = JSON.parse(JSON.stringify(r.days || [createDefaultDay(1)]));
  appState.activeDayIndex = 0;
  appState.meta.activeRoutineId = r.id;
  
  if (typeof genConfig !== "undefined") {
    genConfig.phase = appState.meta.nasmPhase;
    if (typeof syncGenPrescriptionFromPhaseAndMethod === "function") syncGenPrescriptionFromPhaseAndMethod();
  }
  populateDropdowns(r.id);
  syncMetaInputs();
  updateNASMAssistant();
  renderAll();
}

async function saveClientToCloud() {
  const name = document.getElementById("client-name").value.trim();
  if (!name) return alert("Ingrese el nombre del cliente.");
  if (typeof composeMetadataTagsIntoNotes === "function") composeMetadataTagsIntoNotes();

  const existing = appState.clients.find(c => c.name.toLowerCase() === name.toLowerCase());
  const clientObj = {
    id: existing ? existing.id : "cli_" + Date.now(),
    name,
    coachName: appState.meta.coachName,
    goal: appState.meta.clientGoal,
    split: appState.meta.splitType,
    phase: appState.meta.nasmPhase,
    notes: appState.meta.clientNotes,
    updatedAt: new Date().toLocaleDateString()
  };

  if (existing) Object.assign(existing, clientObj);
  else appState.clients.unshift(clientObj);

  appState.meta.clientId = clientObj.id;
  populateDropdowns(document.getElementById("preset-routine-select")?.value || "");
  await sendToGoogleSheet({ action: "saveClient", client: clientObj });
  alert(`Cliente "${name}" guardado con sus niveles de fuerza base.`);
}

async function deleteSelectedClient() {
  const id = document.getElementById("client-select").value;
  if (!id || !confirm("¿Eliminar este cliente del registro?")) return;
  appState.clients = appState.clients.filter(c => c.id !== id);
  if (appState.meta.clientId === id) appState.meta.clientId = "";
  populateDropdowns(appState.meta.activeRoutineId || "");
  await sendToGoogleSheet({ action: "deleteClient", id });
}

async function saveRoutineToCloud() {
  const defaultName = appState.meta.clientName ? `Rutina - ${appState.meta.clientName}` : "Nueva Rutina";
  const name = prompt("Nombre de la rutina para guardar:", defaultName);
  if (!name || !name.trim()) return;
  if (typeof composeMetadataTagsIntoNotes === "function") composeMetadataTagsIntoNotes();

  const existing = appState.routines.find(r => r.name.toLowerCase() === name.trim().toLowerCase());
  const routineObj = {
    id: existing ? existing.id : "rut_" + Date.now(),
    name: name.trim(),
    clientName: appState.meta.clientName || "",
    split: appState.meta.splitType,
    phase: appState.meta.nasmPhase,
    goal: appState.meta.clientGoal,
    notes: appState.meta.clientNotes,
    updatedAt: new Date().toLocaleDateString(),
    days: JSON.parse(JSON.stringify(appState.days))
  };

  if (existing) Object.assign(existing, routineObj);
  else appState.routines.unshift(routineObj);

  appState.meta.activeRoutineId = routineObj.id;
  populateDropdowns(routineObj.id);
  await sendToGoogleSheet({ action: "saveRoutine", routine: routineObj });
  alert(`Rutina "${routineObj.name}" guardada.`);
}

async function deleteSelectedRoutine() {
  const id = document.getElementById("preset-routine-select").value;
  if (!id || !confirm("¿Eliminar esta rutina?")) return;
  appState.routines = appState.routines.filter(r => r.id !== id);
  if (appState.meta.activeRoutineId === id) appState.meta.activeRoutineId = "";
  populateDropdowns("");
  await sendToGoogleSheet({ action: "deleteRoutine", id });
}

function openExportRoutineModal() {
  const modal = document.getElementById("export-routine-modal");
  const selectEl = document.getElementById("export-target-client-select");
  if (!modal || !selectEl) return;

  selectEl.innerHTML = `<option value="">-- Seleccionar Cliente Existente (${appState.clients.length}) --</option>` +
    appState.clients.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("");

  document.getElementById("export-target-client-name").value = "";
  document.getElementById("export-target-routine-name").value = "Rutina - ";
  modal.classList.remove("section-collapsed");
}

function closeExportRoutineModal() {
  document.getElementById("export-routine-modal")?.classList.add("section-collapsed");
}

function onExportClientSelectChange() {
  const id = document.getElementById("export-target-client-select").value;
  const c = (appState.clients || []).find(x => x.id === id);
  const nameEl = document.getElementById("export-target-client-name");
  if (c && nameEl) {
    nameEl.value = c.name;
    updateExportRoutineDefaultName();
  }
}

function updateExportRoutineDefaultName() {
  const clientName = document.getElementById("export-target-client-name").value.trim();
  const rutNameEl = document.getElementById("export-target-routine-name");
  if (rutNameEl) rutNameEl.value = clientName ? `Rutina - ${clientName}` : "Nueva Rutina";
}

async function confirmExportRoutineToClient() {
  const targetClientId = document.getElementById("export-target-client-select").value;
  const targetClientName = document.getElementById("export-target-client-name").value.trim();
  const targetRoutineName = document.getElementById("export-target-routine-name").value.trim() || `Rutina - ${targetClientName}`;
  const recalcWeights = document.getElementById("export-recalc-weights").checked;
  const saveCloud = document.getElementById("export-save-cloud").checked;

  if (!targetClientName) return alert("Selecciona o escribe el nombre del cliente destino.");

  let targetClient = (appState.clients || []).find(
    c => c.id === targetClientId || c.name.toLowerCase() === targetClientName.toLowerCase()
  );

  if (targetClient) {
    appState.meta.clientId = targetClient.id;
    appState.meta.clientName = targetClient.name;
    appState.meta.coachName = targetClient.coachName || appState.meta.coachName;
    appState.meta.clientGoal = targetClient.goal || appState.meta.clientGoal;
    appState.meta.clientNotes = targetClient.notes || "";
  } else {
    appState.meta.clientId = "cli_" + Date.now();
    appState.meta.clientName = targetClientName;
    appState.meta.clientPhone = "";
    appState.meta.clientNotes = "";
    composeMetadataTagsIntoNotes();

    targetClient = {
      id: appState.meta.clientId,
      name: targetClientName,
      coachName: appState.meta.coachName,
      goal: appState.meta.clientGoal,
      split: appState.meta.splitType,
      phase: appState.meta.nasmPhase,
      notes: appState.meta.clientNotes,
      updatedAt: new Date().toLocaleDateString()
    };
    appState.clients.unshift(targetClient);
    if (saveCloud) await sendToGoogleSheet({ action: "saveClient", client: targetClient });
  }

  syncMetaInputs();

  if (recalcWeights && typeof applyBaseStrengthToRoutine === "function") {
    applyBaseStrengthToRoutine(true, extractRMFromNotes(targetClient.notes));
  }

  const newRoutineObj = {
    id: "rut_" + Date.now(),
    name: targetRoutineName,
    clientName: targetClient.name,
    split: appState.meta.splitType,
    phase: appState.meta.nasmPhase,
    goal: appState.meta.clientGoal,
    notes: appState.meta.clientNotes,
    updatedAt: new Date().toLocaleDateString(),
    days: JSON.parse(JSON.stringify(appState.days))
  };

  appState.routines.unshift(newRoutineObj);
  appState.meta.activeRoutineId = newRoutineObj.id;
  populateDropdowns(newRoutineObj.id);
  closeExportRoutineModal();
  renderAll();

  if (saveCloud) await sendToGoogleSheet({ action: "saveRoutine", routine: newRoutineObj });
}

function exportJSON() {
  const a = document.createElement("a");
  a.href = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(appState, null, 2));
  a.download = `respaldo_planificador_${Date.now()}.json`;
  a.click();
}