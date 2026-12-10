const timerElement = document.querySelector("#timer");
const nextBreakElement = document.querySelector("#next-break");
const progressTrack = document.querySelector(".progress-track");
const progressBar = document.querySelector("#progress-bar");
const helperText = document.querySelector("#helper-text");
const dailyTotalElement = document.querySelector("#daily-total");
const dailyBreaksElement = document.querySelector("#daily-breaks");
const scheduleElement = document.querySelector("#reminder-schedule");
const bubble = document.querySelector("#speech-bubble");
const bubbleKicker = document.querySelector("#bubble-kicker");
const bubbleTitle = document.querySelector("#bubble-title");
const bubbleMessage = document.querySelector("#bubble-message");
const snoozeButton = document.querySelector("#snooze-button");
const mascotWidget = document.querySelector("#mascot-widget");
const walkToggle = document.querySelector("#walk-toggle");
const voiceToggle = document.querySelector("#voice-toggle");
const trackingStatus = document.querySelector("#tracking-status");
const trackingStatusText = document.querySelector("#tracking-status-text");

const WARNING_NAMES = {
  1200: "eye break",
  2700: "stretch break",
  3600: "hydration break",
};
const REMINDER_NAMES = {
  eyes: "Eye break",
  stretch: "Stretch break",
  water: "Hydration break",
};
const POLL_INTERVAL_MS = 10000;
const IDLE_TIMEOUT_MS = 60000;

let activeSeconds = 0;
let todayTotalSeconds = 0;
let nextThreshold = 1200;
let pendingSeconds = 0;
let lastActivityAt = Date.now();
let lastTickAt = Date.now();
let isSending = false;
let isResetting = false;
let currentWarning = {
  kind: "welcome",
  message: bubbleMessage.textContent,
};
let walkingEnabled = true;
let walkTimeout = null;
let voiceEnabled = true;

function formatTime(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainingSeconds = seconds % 60;
  return [hours, minutes, remainingSeconds].map((value) => String(value).padStart(2, "0")).join(":");
}

function updateSchedule(reminders = []) {
  scheduleElement.replaceChildren();
  for (const reminder of reminders) {
    const item = document.createElement("li");
    const name = REMINDER_NAMES[reminder.kind] || "Reminder";
    if (reminder.state === "done") {
      item.textContent = `${name} · reminded`;
      item.classList.add("is-done");
    } else if (reminder.state === "snoozed") {
      const minutes = Math.ceil(reminder.remaining_seconds / 60);
      item.textContent = `${name} · snoozed ${minutes} min`;
      item.classList.add("is-snoozed");
    } else {
      const minutes = Math.ceil(reminder.remaining_seconds / 60);
      item.textContent = `${reminder.at_minutes} min · ${name.toLowerCase()} · in ${minutes} min`;
    }
    scheduleElement.append(item);
  }
}

function updateView() {
  timerElement.textContent = formatTime(activeSeconds);
  dailyTotalElement.textContent = formatTime(todayTotalSeconds);
  if (nextThreshold === null) {
    nextBreakElement.textContent = "All reminders complete";
    progressBar.style.width = "100%";
    progressTrack.setAttribute("aria-valuenow", "100");
    return;
  }

  const previousThreshold = nextThreshold === 1200 ? 0 : nextThreshold === 2700 ? 1200 : 2700;
  const progress = Math.min(100, Math.max(0, ((activeSeconds - previousThreshold) / (nextThreshold - previousThreshold)) * 100));
  nextBreakElement.textContent = `${Math.ceil(Math.max(0, nextThreshold - activeSeconds) / 60)} min · ${WARNING_NAMES[nextThreshold]}`;
  progressBar.style.width = `${progress}%`;
  progressTrack.setAttribute("aria-valuenow", String(Math.round(progress)));
}

function updateTrackingStatus(now = Date.now()) {
  const active = document.visibilityState === "visible" && now - lastActivityAt <= IDLE_TIMEOUT_MS;
  const label = active ? "Active" : "Paused";
  trackingStatusText.textContent = label;
  trackingStatus.classList.toggle("is-paused", !active);
  trackingStatus.setAttribute("aria-label", `Screen-time tracking is ${label.toLowerCase()}`);
}

function playGentleSound() {
  if (!document.querySelector("#sound-toggle").checked) return;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return;

  try {
    const audio = new AudioContextClass();
    const oscillator = audio.createOscillator();
    const volume = audio.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(660, audio.currentTime);
    oscillator.frequency.setValueAtTime(880, audio.currentTime + 0.12);
    volume.gain.setValueAtTime(0.0001, audio.currentTime);
    volume.gain.exponentialRampToValueAtTime(0.07, audio.currentTime + 0.03);
    volume.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.35);
    oscillator.connect(volume);
    volume.connect(audio.destination);
    oscillator.start();
    oscillator.stop(audio.currentTime + 0.36);
    oscillator.addEventListener("ended", () => audio.close(), { once: true });
  } catch (error) {
    console.error("Could not play reminder sound.", error);
  }
}

function findFriendlyVoice() {
  const voices = window.speechSynthesis.getVoices();
  const englishVoices = voices.filter((voice) => voice.lang.toLowerCase().startsWith("en"));
  const friendlyVoice = englishVoices.find((voice) =>
    /samantha|zira|jenny|aria|ava|female|google.*english/i.test(voice.name),
  );
  return friendlyVoice || englishVoices[0] || voices[0] || null;
}

function speakMessage(message) {
  if (!voiceEnabled) return;
  if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") {
    helperText.textContent = "Voice reminders are not supported in this browser.";
    return;
  }

  try {
    const utterance = new SpeechSynthesisUtterance(message);
    const voice = findFriendlyVoice();
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else {
      utterance.lang = navigator.language || "en-US";
    }
    utterance.rate = 0.96;
    utterance.pitch = 1.12;
    utterance.volume = 0.9;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  } catch (error) {
    helperText.textContent = "Could not play the voice reminder.";
    console.error(error);
  }
}

function stopVoice() {
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
}

function walkMascot() {
  if (!walkingEnabled) return;
  if (walkTimeout !== null) window.clearTimeout(walkTimeout);
  mascotWidget.classList.remove("is-walking");
  void mascotWidget.offsetWidth;
  mascotWidget.classList.add("is-walking");
  walkTimeout = window.setTimeout(() => {
    mascotWidget.classList.remove("is-walking");
    walkTimeout = null;
  }, 7300);
}

function pulseMascot() {
  mascotWidget.classList.remove("warning-pulse");
  void mascotWidget.offsetWidth;
  mascotWidget.classList.add("warning-pulse");
  window.setTimeout(() => mascotWidget.classList.remove("warning-pulse"), 850);
}

function showWarning(warning) {
  if (!warning) return;
  currentWarning = warning;
  bubbleKicker.textContent = warning.is_preview ? "Quick preview" : "A gentle reminder";
  bubbleTitle.textContent = warning.title;
  bubbleMessage.textContent = warning.message;
  snoozeButton.classList.toggle("is-hidden", !["eyes", "stretch", "water"].includes(warning.kind));
  mascotWidget.classList.toggle("is-tired", warning.kind === "eyes");
  bubble.classList.remove("is-hidden");
  helperText.textContent = warning.message;
  pulseMascot();
  walkMascot();
  speakMessage(warning.message);
  playGentleSound();
}

function applyStatus(data) {
  activeSeconds = data.active_seconds + pendingSeconds;
  todayTotalSeconds = data.today_total_seconds + pendingSeconds;
  nextThreshold = data.next_threshold;
  dailyBreaksElement.textContent = String(data.breaks_taken);
  updateSchedule(data.reminders);
  updateView();
  showWarning(data.warning);
}

async function postJson(path, body = {}) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

async function sendPendingTime() {
  if (isSending || pendingSeconds === 0) return true;
  const seconds = Math.min(pendingSeconds, 30);
  pendingSeconds -= seconds;
  isSending = true;
  try {
    const data = await postJson("/api/tick", { seconds });
    applyStatus(data);
    return true;
  } catch (error) {
    pendingSeconds += seconds;
    helperText.textContent = "Could not reach the reminder service. Your unsent time will be retried.";
    console.error(error);
    return false;
  } finally {
    isSending = false;
  }
}

async function flushPendingTime() {
  while (isSending) await new Promise((resolve) => window.setTimeout(resolve, 25));
  while (pendingSeconds > 0) {
    if (!(await sendPendingTime())) return false;
  }
  return true;
}

function countActiveTime() {
  const now = Date.now();
  const elapsed = Math.floor((now - lastTickAt) / 1000);
  lastTickAt = now;
  updateTrackingStatus(now);
  if (isResetting) return;
  const isActive = document.visibilityState === "visible" && now - lastActivityAt <= IDLE_TIMEOUT_MS;
  if (isActive && elapsed > 0) {
    const countedSeconds = Math.min(elapsed, 10);
    pendingSeconds += countedSeconds;
    activeSeconds += countedSeconds;
    todayTotalSeconds += countedSeconds;
    updateView();
  }
}

async function loadStatus() {
  try {
    const response = await fetch("/api/status");
    if (!response.ok) throw new Error(`Request failed (${response.status})`);
    const data = await response.json();
    applyStatus(data);
    if (!data.warning) walkMascot();
  } catch (error) {
    helperText.textContent = "Could not connect to the reminder service. Please refresh the page.";
    console.error(error);
  }
}

async function previewReminder(kind) {
  try {
    const data = await postJson(`/api/preview/${kind}`);
    data.warning.is_preview = true;
    applyStatus(data);
    helperText.textContent = `${REMINDER_NAMES[data.warning.kind]} preview shown.`;
  } catch (error) {
    helperText.textContent = "Could not show that preview. Please try again.";
    console.error(error);
  }
}

document.addEventListener("pointerdown", () => {
  lastActivityAt = Date.now();
  updateTrackingStatus(lastActivityAt);
});
document.addEventListener("keydown", () => {
  lastActivityAt = Date.now();
  updateTrackingStatus(lastActivityAt);
});
document.addEventListener("scroll", () => {
  lastActivityAt = Date.now();
  updateTrackingStatus(lastActivityAt);
}, { passive: true });
document.addEventListener("visibilitychange", () => {
  lastTickAt = Date.now();
  updateTrackingStatus(lastTickAt);
  if (document.visibilityState === "hidden") sendPendingTime();
});

document.querySelector("#reset-button").addEventListener("click", async () => {
  stopVoice();
  isResetting = true;
  try {
    if (!(await flushPendingTime())) throw new Error("Could not save your active time before the break.");
    applyStatus(await postJson("/api/reset"));
    lastActivityAt = Date.now();
    helperText.textContent = "Break recorded. Enjoy your screen-free moment!";
    bubbleKicker.textContent = "Break time";
    bubbleTitle.textContent = "Well done!";
    bubbleMessage.textContent = "Take a moment away from your screen. I’ll be here when you’re back.";
    snoozeButton.classList.add("is-hidden");
    currentWarning = { kind: "break", message: bubbleMessage.textContent };
    mascotWidget.classList.remove("is-tired");
    bubble.classList.remove("is-hidden");
  } catch (error) {
    helperText.textContent = "Could not record your break. Please try again.";
    console.error(error);
  } finally {
    isResetting = false;
    lastTickAt = Date.now();
  }
});

document.querySelector("#preview-eye").addEventListener("click", () => previewReminder("eye"));
document.querySelector("#preview-stretch").addEventListener("click", () => previewReminder("stretch"));
document.querySelector("#preview-hydration").addEventListener("click", () => previewReminder("hydration"));

document.querySelector("#fast-forward-button").addEventListener("click", async () => {
  isResetting = true;
  try {
    if (!(await flushPendingTime())) throw new Error("Could not save your active time before fast-forwarding.");
    const data = await postJson("/api/fast-forward");
    applyStatus(data);
    helperText.textContent = data.warning ? data.warning.message : data.message;
  } catch (error) {
    helperText.textContent = "Could not fast-forward the timer. Please try again.";
    console.error(error);
  } finally {
    isResetting = false;
    lastTickAt = Date.now();
  }
});

snoozeButton.addEventListener("click", async () => {
  if (!currentWarning || !["eyes", "stretch", "water"].includes(currentWarning.kind)) return;
  stopVoice();
  try {
    const data = await postJson("/api/snooze", { kind: currentWarning.kind });
    applyStatus(data);
    snoozeButton.classList.add("is-hidden");
    helperText.textContent = data.message;
    bubbleTitle.textContent = "No problem!";
    bubbleMessage.textContent = "I’ll gently remind you again after five active minutes.";
    currentWarning = { kind: "snoozed", message: bubbleMessage.textContent };
  } catch (error) {
    helperText.textContent = "Could not snooze the reminder. Please try again.";
    console.error(error);
  }
});

walkToggle.addEventListener("click", () => {
  walkingEnabled = !walkingEnabled;
  walkToggle.textContent = `Walking: ${walkingEnabled ? "On" : "Off"}`;
  walkToggle.setAttribute("aria-pressed", String(walkingEnabled));
  if (walkingEnabled) {
    walkMascot();
  } else {
    if (walkTimeout !== null) window.clearTimeout(walkTimeout);
    walkTimeout = null;
    mascotWidget.classList.remove("is-walking");
  }
});

voiceToggle.addEventListener("click", () => {
  voiceEnabled = !voiceEnabled;
  voiceToggle.textContent = voiceEnabled ? "Mute Voice" : "Unmute Voice";
  voiceToggle.setAttribute("aria-pressed", String(!voiceEnabled));
  if (voiceEnabled) {
    if (currentWarning) speakMessage(currentWarning.message);
  } else {
    stopVoice();
  }
});

document.querySelector("#replay-voice").addEventListener("click", () => {
  if (currentWarning) speakMessage(currentWarning.message);
});

document.querySelector("#close-bubble").addEventListener("click", () => {
  stopVoice();
  bubble.classList.add("is-hidden");
  helperText.textContent = "Reminder dismissed. Your timer is still running.";
});

updateTrackingStatus();
loadStatus();
window.setInterval(countActiveTime, 1000);
window.setInterval(sendPendingTime, POLL_INTERVAL_MS);
