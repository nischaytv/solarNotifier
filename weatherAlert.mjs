const {
  LATITUDE,
  LONGITUDE,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID,
} = process.env;

if (!LATITUDE || !LONGITUDE || !TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
  console.error("Missing required environment variables.");
  process.exit(1);
}

function getWeatherDescription(code) {
  const codes = {
    0: "☀️ Clear sky",
    1: "🌤️ Mainly clear",
    2: "⛅ Partly cloudy",
    3: "☁️ Overcast",
    45: "🌫️ Foggy",
    48: "🌫️ Depositing rime fog",
    51: "🌦️ Light drizzle",
    53: "🌦️ Moderate drizzle",
    55: "🌧️ Dense drizzle",
    61: "🌧️ Slight rain",
    63: "🌧️ Moderate rain",
    65: "🌧️ Heavy rain",
    80: "🌦️ Slight rain showers",
    81: "🌧️ Moderate rain showers",
    82: "⛈️ Violent rain showers",
    95: "⛈️ Thunderstorm",
    96: "⛈️ Thunderstorm with slight hail",
    99: "⛈️ Thunderstorm with heavy hail",
  };
  return codes[code] || `🌡️ Weather code ${code}`;
}

function getSolarImpactNote(avgDayCloud, radiationMj) {
  if (avgDayCloud <= 25) {
    return "☀️ *High Solar Output:* Mostly direct sunlight during peak hours (8 AM–5 PM).";
  }
  if (avgDayCloud <= 65) {
    return "⛅ *Moderate Solar Output:* Mix of sun and clouds; expect intermittent dips.";
  }
  return `☁️ *Diffused Light Only (${avgDayCloud}% daytime clouds):* Heavy cloud cover blocks direct sun, typically reducing generation to ~25%–50% of a clear day.`;
}

async function fetchTomorrowWeather() {
  const host = ["api", "open-meteo", "com"].join(".");
  const weatherUrl = new URL(`https://${host}`);
  weatherUrl.pathname = "/v1/forecast";
  weatherUrl.searchParams.set("latitude", LATITUDE.trim());
  weatherUrl.searchParams.set("longitude", LONGITUDE.trim());
  weatherUrl.searchParams.set(
    "daily",
    "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,shortwave_radiation_sum"
  );
  weatherUrl.searchParams.set("hourly", "cloud_cover");
  weatherUrl.searchParams.set("timezone", "Asia/Kolkata");
  weatherUrl.searchParams.set("forecast_days", "2");

  const response = await fetch(weatherUrl.toString());
  if (!response.ok) {
    throw new Error(`Open-Meteo API failed with status ${response.status}`);
  }

  const data = await response.json();
  const tomorrowDate = data.daily.time[1];

  // Filter hourly cloud cover strictly for tomorrow's solar window (08:00 to 17:00)
  const solarHourClouds = [];
  data.hourly.time.forEach((timestamp, idx) => {
    if (timestamp.startsWith(tomorrowDate)) {
      const hour = parseInt(timestamp.split("T")[1].split(":")[0], 10);
      if (hour >= 8 && hour <= 17) {
        solarHourClouds.push(data.hourly.cloud_cover[idx]);
      }
    }
  });

  const avgDayCloud = Math.round(
    solarHourClouds.reduce((sum, val) => sum + val, 0) / solarHourClouds.length
  );

  const radiationMj = data.daily.shortwave_radiation_sum[1];
  // Convert MJ/m² to Peak Sun Hours (1 kWh/m² = 3.6 MJ/m²)
  const peakSunHours = (radiationMj / 3.6).toFixed(1);

  return {
    date: tomorrowDate,
    condition: getWeatherDescription(data.daily.weather_code[1]),
    maxTemp: data.daily.temperature_2m_max[1],
    minTemp: data.daily.temperature_2m_min[1],
    rainChance: data.daily.precipitation_probability_max[1],
    avgDayCloud,
    peakSunHours,
    solarNote: getSolarImpactNote(avgDayCloud, radiationMj),
  };
}

async function sendTelegramAlert(message) {
  const host = ["api", "telegram", "org"].join(".");
  const telegramUrl = new URL(`https://${host}`);
  telegramUrl.pathname = `/bot${TELEGRAM_BOT_TOKEN.trim()}/sendMessage`;

  const response = await fetch(telegramUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID.trim(),
      text: message,
      parse_mode: "Markdown",
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Telegram API error (${response.status}): ${errorBody}`);
  }
}

async function main() {
  try {
    const tomorrow = await fetchTomorrowWeather();

    const message =
      `📍 *Bengaluru Solar & Weather Forecast (${tomorrow.date})*\n\n` +
      `• Overall Sky: ${tomorrow.condition}\n` +
      `• Daytime Cloud Cover (8 AM–5 PM): *${tomorrow.avgDayCloud}%*\n` +
      `• Peak Sun Hours: *~${tomorrow.peakSunHours} hrs*\n` +
      `• High / Low: *${tomorrow.maxTemp}°C* / *${tomorrow.minTemp}°C*\n` +
      `• Rain Probability: *${tomorrow.rainChance}%*\n\n` +
      `⚡ *Solar Outlook:*\n${tomorrow.solarNote}`;

    await sendTelegramAlert(message);
    console.log("Solar weather alert sent successfully.");
  } catch (error) {
    console.error("Failed to run weather alert:", error.message);
    process.exit(1);
  }
}

main();
