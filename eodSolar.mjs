// eodSolar.mjs - Complete with Google Sheets & Secret-Based Local Temperature
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.join(__dirname, 'solar-state.json');
const DATA_FILE = path.join(__dirname, 'solar-data.json');

const CONFIG = {
  baseUrl: ['https://', 'gateway', '.isolarcloud.in'].join(''),
  appKey: process.env.ISOLAR_APP_KEY || 'YOUR_APP_KEY',
  secretKey: process.env.ISOLAR_SECRET_KEY || 'YOUR_SECRET_KEY',
  username: process.env.ISOLAR_USERNAME || 'YOUR_ISOLARCLOUD_EMAIL',
  password: process.env.ISOLAR_PASSWORD || 'YOUR_ISOLARCLOUD_PASSWORD',
  psId: process.env.ISOLAR_PLANT_ID || 'YOUR_PLANT_ID',

  // Location Coordinates from GitHub Secrets
  latitude: process.env.LATITUDE || '',
  longitude: process.env.LONGITUDE || '',

  // Set DRY_RUN=true when testing locally
  dryRun: process.env.DRY_RUN === 'true',

  // Specific Milestone & EOD Settings (IST)
  milestonesKwh: [1, 10],
  eodHourIst: 18,
  eodMinuteIst: 30,

  // Daytime Offline Detection Window (IST)
  dayStartHourIst: 7,
  dayStartMinuteIst: 30,
  dayEndHourIst: 17,
  dayEndMinuteIst: 30,
  staleThresholdMinutes: 45,

  // Telegram & Google Sheets Settings
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || 'YOUR_TELEGRAM_BOT_TOKEN',
  telegramChatId: process.env.TELEGRAM_CHAT_ID || 'YOUR_TELEGRAM_CHAT_ID',
  googleSheetWebhookUrl: process.env.GOOGLE_SHEET_WEBHOOK_URL || '',
};

// --- STATE & JSON DATA PERSISTENCE ---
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
  if (CONFIG.dryRun) {
    console.log('[DRY_RUN] Skipped saving solar-state.json');
    return;
  }
  await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

async function fetchCurrentTempC() {
  if (!CONFIG.latitude || !CONFIG.longitude) {
    console.log('⚠️ LATITUDE / LONGITUDE secrets not set; skipping temperature');
    return null;
  }

  try {
    const weatherHost = ['https://', 'api', '.open-meteo.com'].join('');
    const url = `${weatherHost}/v1/forecast?latitude=${encodeURIComponent(CONFIG.latitude)}&longitude=${encodeURIComponent(CONFIG.longitude)}&current=temperature_2m`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const json = await res.json();
    const temp = json?.current?.temperature_2m;
    return typeof temp === 'number' ? Number(temp.toFixed(1)) : null;
  } catch {
    return null;
  }
}

async function publishJsonData(payload, ist, currentTempC) {
  let existingHistory = [];
  try {
    const raw = await fs.readFile(DATA_FILE, 'utf8');
    const prev = JSON.parse(raw);
    if (prev.date === ist.dateStr && Array.isArray(prev.intradayHistory)) {
      existingHistory = prev.intradayHistory;
    }
  } catch {
    // No previous data file or new day
  }

  const lastEntry = existingHistory[existingHistory.length - 1];
  if (!lastEntry || lastEntry.timeIst !== ist.timeStr) {
    existingHistory.push({
      timeIst: ist.timeStr,
      powerWatts: payload.live.powerWatts,
      todayKwh: payload.generation.todayKwh,
      tempC: currentTempC,
    });
  }

  const validTemps = existingHistory
    .map((entry) => entry.tempC)
    .filter((t) => typeof t === 'number' && !Number.isNaN(t));

  const avgTempC =
    validTemps.length > 0
      ? Number((validTemps.reduce((sum, t) => sum + t, 0) / validTemps.length).toFixed(1))
      : currentTempC;
  const maxTempC =
    validTemps.length > 0 ? Number(Math.max(...validTemps).toFixed(1)) : currentTempC;

  const output = {
    ...payload,
    weather: {
      currentTempC,
      avgTempC,
      maxTempC,
      unit: '°C',
    },
    intradayHistory: existingHistory,
  };

  if (CONFIG.dryRun) {
    console.log('\n--- [DRY_RUN] SOLAR-DATA.JSON PREVIEW ---');
    console.log(JSON.stringify(output, null, 2));
    console.log('-----------------------------------------\n');
    return { avgTempC, maxTempC };
  }

  await fs.writeFile(DATA_FILE, JSON.stringify(output, null, 2), 'utf8');
  console.log(`[${ist.timeStr}] 📄 Updated solar-data.json (Avg Temp: ${avgTempC ?? 'N/A'}°C)`);
  return { avgTempC, maxTempC };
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

// --- TELEGRAM & GOOGLE SHEETS SENDERS ---
async function sendTelegramMessage(text) {
  if (CONFIG.dryRun) {
    console.log('\n--- [DRY_RUN] TELEGRAM MESSAGE PREVIEW ---');
    console.log(text);
    console.log('------------------------------------------\n');
    return;
  }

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

async function syncToGoogleSheet(payload) {
  if (CONFIG.dryRun || !CONFIG.googleSheetWebhookUrl) return;

  try {
    const res = await fetch(CONFIG.googleSheetWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow',
    });

    if (!res.ok) {
      console.error(`Google Sheet sync failed (${res.status}): ${await res.text()}`);
    } else {
      console.log('📊 Synced row to Google Sheet');
    }
  } catch (err) {
    console.error('Google Sheet sync error:', err.message);
  }
}

// --- IST TIME & SUNGROW TIMESTAMP PARSER ---
function getIstParts(dateObj = new Date()) {
  const validDate = Number.isNaN(dateObj.getTime()) ? new Date() : dateObj;
  const dateStr = validDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const displayDate = validDate.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  const timeStr = validDate.toLocaleTimeString('en-IN', {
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
    }).format(validDate)
  );
  const minute = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      minute: '2-digit',
    }).format(validDate)
  );

  return {
    nowMs: validDate.getTime(),
    isoUtc: validDate.toISOString(),
    dateStr,
    displayDate,
    timeStr,
    hour,
    minute,
  };
}

function parseSungrowIstTimestamp(rawTs) {
  if (!rawTs) return null;
  const str = String(rawTs).trim();

  if (/^\d{14}$/.test(str)) {
    const iso = `${str.slice(0, 4)}-${str.slice(4, 6)}-${str.slice(6, 8)}T${str.slice(8, 10)}:${str.slice(10, 12)}:${str.slice(12, 14)}+05:30`;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? null : ms;
  }

  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(str)) {
    const iso = str.replace(/\s+/, 'T') + '+05:30';
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? null : ms;
  }

  const fallback = Date.parse(str);
  return Number.isNaN(fallback) ? null : fallback;
}

// --- ESTIMATE EXACT MILESTONE CROSSING TIME ---
function estimateMilestoneTime(plant, todayKwhNum, targetKwh, fallbackTimeStr) {
  const parsedUpdateMs = parseSungrowIstTimestamp(plant.curr_power_update_time);
  const baseMs = parsedUpdateMs ?? Date.now();

  const rawPower = parseFloat(plant.curr_power?.value);
  const unit = String(plant.curr_power?.unit ?? 'W').toLowerCase();
  const powerWatts = Number.isNaN(rawPower) ? 0 : unit === 'kw' ? rawPower * 1000 : rawPower;

  const excessKwh = todayKwhNum - targetKwh;
  if (excessKwh <= 0 || powerWatts <= 50) {
    return getIstParts(new Date(baseMs)).timeStr || fallbackTimeStr;
  }

  const minsAgo = Math.min(Math.round(((excessKwh * 1000) / powerWatts) * 60), 120);
  const estimatedMs = baseMs - minsAgo * 60 * 1000;

  return getIstParts(new Date(estimatedMs)).timeStr;
}

// --- MAIN SINGLE-RUN EXECUTION ---
async function run() {
  const ist = getIstParts();

  try {
    const state = await loadState(ist.dateStr);

    // 1. Authenticate & fetch area temperature in parallel
    const [loginRes, currentTempC] = await Promise.all([
      callSungrowApi('/openapi/login', {
        user_account: CONFIG.username,
        user_password: CONFIG.password,
      }),
      fetchCurrentTempC(),
    ]);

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

    const todayKwhNum = parseFloat(plant.today_energy?.value ?? '0') || 0;
    const rawPowerVal = parseFloat(plant.curr_power?.value);
    const powerUnit = plant.curr_power?.unit ?? 'W';
    const powerWatts = Number.isNaN(rawPowerVal)
      ? 0
      : String(powerUnit).toLowerCase() === 'kw'
        ? Math.round(rawPowerVal * 1000)
        : rawPowerVal;

    const currPowerDisplay = Number.isNaN(rawPowerVal)
      ? '0 W (Standby)'
      : `${rawPowerVal} ${powerUnit}`;
    const todayIncomeNum = parseFloat(plant.today_income?.value ?? '0') || 0;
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
    const lastUpdateMs = parseSungrowIstTimestamp(plant.curr_power_update_time);
    if (lastUpdateMs !== null) {
      minutesSinceUpdate = Math.floor((ist.nowMs - lastUpdateMs) / 60000);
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

    // 4. Publish JSON Data & Compute Daytime Avg Temperature
    const totalEnergyNum = parseFloat(plant.total_energy?.value ?? '0') || 0;
    const totalIncomeNum = parseFloat(plant.total_income?.value ?? '0') || 0;
    const eqHoursNum = parseFloat(plant.equivalent_hour?.value ?? '0') || 0;
    const co2TodayNum = parseFloat(plant.co2_reduce?.value ?? '0') || 0;

    const { avgTempC, maxTempC } = await publishJsonData(
      {
        plantId: String(plant.ps_id),
        plantName: plant.ps_name,
        date: ist.dateStr,
        lastCheckedIst: `${ist.displayDate}, ${ist.timeStr} IST`,
        lastCheckedUtc: ist.isoUtc,
        inverterLastTelemetry: plant.curr_power_update_time ?? null,
        live: {
          powerWatts,
          display: currPowerDisplay,
          status: psStatus === 1 ? 'online' : 'offline',
          statusCode: psStatus,
        },
        generation: {
          todayKwh: todayKwhNum,
          peakSunHours: eqHoursNum,
          totalEnergy: totalEnergyNum,
          totalEnergyUnit: plant.total_energy?.unit ?? 'kWh',
        },
        savings: {
          currency: 'INR',
          todayInr: todayIncomeNum,
          totalInr: totalIncomeNum,
          co2AvoidedTodayKg: co2TodayNum,
        },
        health: {
          healthy: issues.length === 0,
          faultCount,
          alarmCount,
          issues,
        },
      },
      ist,
      currentTempC
    );

    // 5. Send Fault / Recovery Alerts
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
        console.log(`[${ist.timeStr}] 🚨 Fault/Offline Alert: ${reasonText}`);

        state.alertActive = true;
        state.lastAlertReason = reasonText;
        await saveState(state);
      }
    } else if (state.alertActive) {
      const recoveryMsg = [
        `✅ *Solar System Recovered — ${plant.ps_name}*`,
        `🕒 *Time:* ${ist.timeStr} IST`,
        `☀️ *Current Output:* ${currPowerDisplay}`,
        `🔋 *Total Today:* ${todayKwhNum} kWh`,
      ].join('\n');

      await sendTelegramMessage(recoveryMsg);
      console.log(`[${ist.timeStr}] ✅ System Recovery Alert!`);

      state.alertActive = false;
      state.lastAlertReason = '';
      await saveState(state);
    }

    // 6. Notify ONLY at 1st unit (1 kWh) and 10th unit (10 kWh)
    const pendingMilestones = CONFIG.milestonesKwh.filter(
      (m) => todayKwhNum >= m && !state.notifiedMilestones.includes(m)
    );

    if (pendingMilestones.length > 0) {
      const highestReached = Math.max(...pendingMilestones);
      const reachedTime = estimateMilestoneTime(plant, todayKwhNum, highestReached, ist.timeStr);

      const milestoneMsg = [
        `⚡ *Solar Milestone: ${highestReached} Unit${highestReached > 1 ? 's' : ''} Generated!*`,
        `🎯 *Reached At:* ~${reachedTime} IST`,
        `📨 *Alert Sent:* ${ist.timeStr} IST`,
        `🔋 *Total Now:* ${todayKwhNum} kWh`,
        `☀️ *Current Output:* ${currPowerDisplay}`,
        `💰 *Est. Savings Today:* ${todayIncome}`,
      ].join('\n');

      await sendTelegramMessage(milestoneMsg);
      console.log(
        `[${ist.timeStr}] ✅ ${highestReached} kWh milestone alert (reached ~${reachedTime})!`
      );

      const sheetMilestonePayload = {
        date: ist.displayDate,
        dailyTotalKwh: todayKwhNum,
        peakSunHours: eqHoursNum,
        todayInr: todayIncomeNum,
        totalEnergy: totalEnergyNum,
        avgTempC,
        maxTempC,
        lastUpdated: `${ist.timeStr} IST`,
      };
      if (pendingMilestones.includes(1)) {
        sheetMilestonePayload.milestone1Time = estimateMilestoneTime(plant, todayKwhNum, 1, ist.timeStr);
      }
      if (pendingMilestones.includes(10)) {
        sheetMilestonePayload.milestone10Time = estimateMilestoneTime(plant, todayKwhNum, 10, ist.timeStr);
      }
      await syncToGoogleSheet(sheetMilestonePayload);

      state.notifiedMilestones.push(...pendingMilestones);
      await saveState(state);
    } else {
      console.log(
        `[${ist.timeStr}] Today: ${todayKwhNum} kWh | Live: ${currPowerDisplay} | Temp: ${currentTempC ?? 'N/A'}°C`
      );
    }

    // 7. Send End-of-Day Summary once after 18:30 IST
    const isPastEodTime =
      ist.hour > CONFIG.eodHourIst ||
      (ist.hour === CONFIG.eodHourIst && ist.minute >= CONFIG.eodMinuteIst);

    if (isPastEodTime && !state.eodSent) {
      const eqHours = `${eqHoursNum} ${plant.equivalent_hour?.unit ?? 'h'}`;
      const totalEnergy = `${totalEnergyNum} ${plant.total_energy?.unit ?? 'kWh'}`;
      const totalIncome = `₹${totalIncomeNum}`;
      const co2Today = `${co2TodayNum} ${plant.co2_reduce?.unit ?? 'kg'}`;
      const totalIssues = faultCount + alarmCount;
      const statusText = totalIssues === 0 ? '✅ Normal (0 faults)' : `⚠️ ${totalIssues} alert(s)`;
      const tempLine =
        avgTempC !== null ? `🌡️ *Daytime Temp:* Avg ${avgTempC}°C (Max ${maxTempC}°C)` : null;

      const eodMsg = [
        `☀️ *End-of-Day Solar Report — ${plant.ps_name}*`,
        `📅 *Date:* ${ist.displayDate}`,
        ``,
        `⚡ *Today's Generation:* ${todayKwhNum} kWh`,
        `⏱️ *Peak Sun Hours:* ${eqHours}`,
        ...(tempLine ? [tempLine] : []),
        `💰 *Est. Today's Value:* ${todayIncome}`,
        `🌱 *CO₂ Avoided Today:* ${co2Today}`,
        ``,
        `📊 *Lifetime Total:* ${totalEnergy} (${totalIncome})`,
        `🛡️ *System Health:* ${statusText}`,
      ].join('\n');

      await sendTelegramMessage(eodMsg);
      console.log(`[${ist.timeStr}] 🌙 End-of-Day Solar Report!`);

      await syncToGoogleSheet({
        date: ist.displayDate,
        dailyTotalKwh: todayKwhNum,
        peakSunHours: eqHoursNum,
        todayInr: todayIncomeNum,
        totalEnergy: totalEnergyNum,
        avgTempC,
        maxTempC,
        lastUpdated: `${ist.timeStr} IST (EOD)`,
      });

      state.eodSent = true;
      await saveState(state);
    }
    // 8. Always sync today's running summary row to Google Sheet
    await syncToGoogleSheet({
      date: ist.displayDate,
      dailyTotalKwh: todayKwhNum,
      peakSunHours: eqHoursNum,
      todayInr: todayIncomeNum,
      totalEnergy: totalEnergyNum,
      avgTempC,
      maxTempC,
      lastUpdated: `${ist.timeStr} IST`,
    });
  } catch (err) {
    console.error(`[${ist.timeStr}] ❌ Check failed:`, err.message);
    process.exitCode = 1;
  }
}

run();
