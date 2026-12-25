//old working code

// eodSolar.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.join(__dirname, 'solar-state.json');

const CONFIG = {
  baseUrl: ['https://', 'gateway', '.isolarcloud.in'].join(''),
  appKey: process.env.ISOLAR_APP_KEY || 'YOUR_APP_KEY',
  secretKey: process.env.ISOLAR_SECRET_KEY || 'YOUR_SECRET_KEY',
  username: process.env.ISOLAR_USERNAME || 'YOUR_ISOLARCLOUD_EMAIL',
  password: process.env.ISOLAR_PASSWORD || 'YOUR_ISOLARCLOUD_PASSWORD',
  psId: process.env.ISOLAR_PLANT_ID || 'YOUR_PLANT_ID',

  // Specific Milestone & EOD Settings (IST)
  milestonesKwh: [1, 10], // Notify ONLY at 1st unit (1 kWh) and 10th unit (10 kWh)
  eodHourIst: 18,         // Send End-of-Day summary at/after 18:30 IST
  eodMinuteIst: 30,

  // Daytime Offline Detection Window (IST)
  dayStartHourIst: 7,
  dayStartMinuteIst: 30,
  dayEndHourIst: 17,
  dayEndMinuteIst: 30,
  staleThresholdMinutes: 45,

  // Telegram Settings
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || 'YOUR_TELEGRAM_BOT_TOKEN',
  telegramChatId: process.env.TELEGRAM_CHAT_ID || 'YOUR_TELEGRAM_CHAT_ID',
};

// --- STATE PERSISTENCE ---
async function loadState(todayIst) {
  try {
    const raw = await fs.readFile(STATE_FILE, 'utf8');
    const state = JSON.parse(raw);
    if (state.date === todayIst) {
      return {
        date: todayIst,
        notifiedMilestones: Array.isArray(state.notifiedMilestones) ? state.notifiedMilestones : [],
        eodSent: state.eodSent ?? false,
        alertActive: state.alertActive ?? false,
        lastAlertReason: state.lastAlertReason ?? '',
      };
    }
  } catch {
    // First run today
  }
  return {
    date: todayIst,
    notifiedMilestones: [],
    eodSent: false,
    alertActive: false,
    lastAlertReason: '',
  };
}

async function saveState(state) {
  await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

// --- API REQUEST WRAPPER ---
async function callSungrowApi(endpoint, payloadObj) {
  const fullPayload = {
    appkey: CONFIG.appKey,
    sys_code: 207,
    lang: '_en_US',
    ...payloadObj,
  };

  const originUrl = ['https://', 'developer-api', '.isolarcloud.in'].join('');

  const response = await fetch(`${CONFIG.baseUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      'Accept': 'application/json, text/plain, */*',
      'Origin': originUrl,
      'Referer': `${originUrl}/`,
      'x-access-key': CONFIG.secretKey,
      'x-sign-code': '0',
      'sys_code': '200',
    },
    body: JSON.stringify(fullPayload),
  });

  const rawText = await response.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`HTTP ${response.status} non-JSON response: ${rawText.slice(0, 150)}`);
  }

  if (data.result_code !== '1') {
    throw new Error(`API ${endpoint} failed (${data.result_code}): ${data.result_msg}`);
  }

  return data;
}

// --- TELEGRAM SENDER ---
async function sendTelegramMessage(text) {
  const telegramBase = ['https://', 'api', '.telegram.org'].join('');
  const url = `${telegramBase}/bot${CONFIG.telegramBotToken}/sendMessage`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: CONFIG.telegramChatId,
      text,
      parse_mode: 'Markdown',
    }),
  });

  if (!res.ok) {
    throw new Error(`Telegram API Error (${res.status}): ${await res.text()}`);
  }
}

// --- IST TIME HELPER ---
function getIstParts() {
  const now = new Date();
  const dateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const displayDate = now.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  const timeStr = now.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      hour12: false,
    }).format(now)
  );
  const minute = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      minute: '2-digit',
    }).format(now)
  );

  return { nowMs: now.getTime(), dateStr, displayDate, timeStr, hour, minute };
}

// --- MAIN SINGLE-RUN EXECUTION ---
async function run() {
  const ist = getIstParts();

  try {
    const state = await loadState(ist.dateStr);

    // 1. Authenticate
    const loginRes = await callSungrowApi('/openapi/login', {
      user_account: CONFIG.username,
      user_password: CONFIG.password,
    });
    const token = loginRes?.result_data?.token;
    if (!token) throw new Error('No token returned from /openapi/login');

    // 2. Fetch Power Station List
    const plantRes = await callSungrowApi('/openapi/getPowerStationList', {
      token,
      curPage: 1,
      size: 10,
    });

    const plants = plantRes?.result_data?.pageList || [];
    const plant =
      plants.find((p) => String(p.ps_id) === String(CONFIG.psId)) || plants[0];
    if (!plant) throw new Error('Plant not found in response');

    const todayKwhNum = parseFloat(plant.today_energy?.value ?? '0');
    const currPowerW = plant.curr_power?.value ?? '0';
    const currPowerUnit = plant.curr_power?.unit ?? 'W';
    const todayIncome = `₹${plant.today_income?.value ?? '0'}`;

    // 3. Fault & Daytime Offline Health Check
    const faultCount = Number(plant.fault_count ?? 0);
    const alarmCount = Number(plant.alarm_count ?? 0);
    const psStatus = Number(plant.ps_status ?? 1);

    const currentMins = ist.hour * 60 + ist.minute;
    const dayStartMins = CONFIG.dayStartHourIst * 60 + CONFIG.dayStartMinuteIst;
    const dayEndMins = CONFIG.dayEndHourIst * 60 + CONFIG.dayEndMinuteIst;
    const isDaytime = currentMins >= dayStartMins && currentMins <= dayEndMins;

    let minutesSinceUpdate = 0;
    if (plant.curr_power_update_time) {
      const lastUpdateMs = Date.parse(plant.curr_power_update_time);
      if (!Number.isNaN(lastUpdateMs)) {
        minutesSinceUpdate = Math.floor((ist.nowMs - lastUpdateMs) / 60000);
      }
    }

    const issues = [];
    if (faultCount > 0) issues.push(`${faultCount} active inverter fault(s)`);
    if (alarmCount > 0) issues.push(`${alarmCount} active alarm(s)`);
    if (isDaytime && psStatus !== 1) {
      issues.push(`Inverter offline during daylight (status code: ${psStatus})`);
    }
    if (isDaytime && minutesSinceUpdate > CONFIG.staleThresholdMinutes) {
      issues.push(`No telemetry update for ${minutesSinceUpdate} mins (possible Wi-Fi/MCB drop)`);
    }

    if (issues.length > 0) {
      const reasonText = issues.join('; ');
      if (!state.alertActive || state.lastAlertReason !== reasonText) {
        const alertMsg = [
          `🚨 *Solar Alert — ${plant.ps_name}*`,
          `🕒 *Time:* ${ist.timeStr} IST`,
          `⚠️ *Issue:* ${reasonText}`,
          `⚡ *Generated Before Issue:* ${todayKwhNum} kWh`,
          `🔌 *Tip:* Check Solar AC MCB, grid supply, or 2.4 GHz Wi-Fi.`,
        ].join('\n');

        await sendTelegramMessage(alertMsg);
        console.log(`[${ist.timeStr}] 🚨 Sent Fault/Offline Alert: ${reasonText}`);

        state.alertActive = true;
        state.lastAlertReason = reasonText;
        await saveState(state);
      }
    } else if (state.alertActive) {
      const recoveryMsg = [
        `✅ *Solar System Recovered — ${plant.ps_name}*`,
        `🕒 *Time:* ${ist.timeStr} IST`,
        `☀️ *Current Output:* ${currPowerW} ${currPowerUnit}`,
        `🔋 *Total Today:* ${todayKwhNum} kWh`,
      ].join('\n');

      await sendTelegramMessage(recoveryMsg);
      console.log(`[${ist.timeStr}] ✅ Sent System Recovery Alert!`);

      state.alertActive = false;
      state.lastAlertReason = '';
      await saveState(state);
    }

    // 4. Notify ONLY at 1st unit (1 kWh) and 10th unit (10 kWh)
    const pendingMilestones = CONFIG.milestonesKwh.filter(
      (m) => todayKwhNum >= m && !state.notifiedMilestones.includes(m)
    );

    if (pendingMilestones.length > 0) {
      const highestReached = Math.max(...pendingMilestones);
      const milestoneMsg = [
        `⚡ *Solar Milestone: ${highestReached} Unit${highestReached > 1 ? 's' : ''} Generated!*`,
        `🕒 *Time:* ${ist.timeStr} IST`,
        `🔋 *Total Today:* ${todayKwhNum} kWh`,
        `☀️ *Current Output:* ${currPowerW} ${currPowerUnit}`,
        `💰 *Est. Savings Today:* ${todayIncome}`,
      ].join('\n');

      await sendTelegramMessage(milestoneMsg);
      console.log(`[${ist.timeStr}] ✅ Sent ${highestReached} kWh milestone alert!`);

      state.notifiedMilestones.push(...pendingMilestones);
      await saveState(state);
    } else {
      console.log(
        `[${ist.timeStr}] Today: ${todayKwhNum} kWh | Live: ${currPowerW} ${currPowerUnit} (Notified: [${state.notifiedMilestones.join(', ')}])`
      );
    }

    // 5. Send End-of-Day Summary once after 18:30 IST
    const isPastEodTime =
      ist.hour > CONFIG.eodHourIst ||
      (ist.hour === CONFIG.eodHourIst && ist.minute >= CONFIG.eodMinuteIst);

    if (isPastEodTime && !state.eodSent) {
      const eqHours = `${plant.equivalent_hour?.value ?? '0'} ${plant.equivalent_hour?.unit ?? 'h'}`;
      const totalEnergy = `${plant.total_energy?.value ?? '0'} ${plant.total_energy?.unit ?? 'kWh'}`;
      const totalIncome = `₹${plant.total_income?.value ?? '0'}`;
      const co2Today = `${plant.co2_reduce?.value ?? '0'} ${plant.co2_reduce?.unit ?? 'kg'}`;
      const totalIssues = faultCount + alarmCount;
      const statusText = totalIssues === 0 ? '✅ Normal (0 faults)' : `⚠️ ${totalIssues} alert(s)`;

      const eodMsg = [
        `☀️ *End-of-Day Solar Report — ${plant.ps_name}*`,
        `📅 *Date:* ${ist.displayDate}`,
        ``,
        `⚡ *Today's Generation:* ${todayKwhNum} kWh`,
        `⏱️ *Peak Sun Hours:* ${eqHours}`,
        `💰 *Est. Today's Value:* ${todayIncome}`,
        `🌱 *CO₂ Avoided Today:* ${co2Today}`,
        ``,
        `📊 *Lifetime Total:* ${totalEnergy} (${totalIncome})`,
        `🛡️ *System Health:* ${statusText}`,
      ].join('\n');

      await sendTelegramMessage(eodMsg);
      console.log(`[${ist.timeStr}] 🌙 Sent End-of-Day Solar Report!`);

      state.eodSent = true;
      await saveState(state);
    }
  } catch (err) {
    console.error(`[${ist.timeStr}] ❌ Check failed:`, err.message);
    process.exitCode = 1;
  }
}

run();
