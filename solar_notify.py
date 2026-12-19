import datetime
import json
import os
from zoneinfo import ZoneInfo
import requests

TZ = ZoneInfo("Asia/Kolkata")
STATE_PATH = "state.json"

TELEGRAM_BOT_TOKEN = os.environ["TELEGRAM_BOT_TOKEN"]
TELEGRAM_CHAT_ID = os.environ["TELEGRAM_CHAT_ID"]

import os

expected = [
    "ISOLAR_APP_KEY",
    "ISOLAR_PASSWORD",
    "ISOLAR_PLANT_ID",
    "ISOLAR_USERNAME",
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_CHAT_ID",
]
missing = [k for k in expected if not os.environ.get(k)]
print("Present env keys:", sorted(k for k in expected if k not in missing))
if missing:
    raise RuntimeError(f"Missing env vars: {missing}")

USERNAME = os.environ["ISOLAR_USERNAME"]

BASE_URL = os.environ.get("ISOLAR_BASE_URL", "https://gateway.isolarcloud.com")
APP_KEY = os.environ["ISOLAR_APP_KEY"]

PASSWORD = os.environ["ISOLAR_PASSWORD"]
PLANT_ID = os.environ["ISOLAR_PLANT_ID"]

FIRST_KW = float(os.environ.get("FIRST_KW", "1.0"))
MILESTONE_KW = float(os.environ.get("MILESTONE_KW", "10.0"))
TARIFF_PER_KWH = float(os.environ.get("TARIFF_PER_KWH", "3.56"))

BENGALURU_LAT = os.environ.get("SOLAR_LAT", "12.9716")
BENGALURU_LON = os.environ.get("SOLAR_LON", "77.5946")


def push(title: str, body: str, priority: str = "default") -> None:
    disable_sound = priority == "low"
    text = f"<b>{title}</b>\n{body}"
    resp = requests.post(
        f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage",
        json={
            "chat_id": TELEGRAM_CHAT_ID,
            "text": text,
            "parse_mode": "HTML",
            "disable_notification": disable_sound,
        },
        timeout=15,
    )
    resp.raise_for_status()


def fetch_telemetry() -> tuple[float, float]:
    # Confirm exact login & telemetry paths/fields for your portal approval before first live run
    login_resp = requests.post(
        f"{BASE_URL}/openapi/login",
        json={"appkey": APP_KEY, "user_account": USERNAME, "user_password": PASSWORD},
        timeout=15,
    )
    login_resp.raise_for_status()
    login_json = login_resp.json()
    token = (login_json.get("result_data") or {}).get("token")
    if not token:
        raise RuntimeError(f"Login failed or missing token: {login_json}")

    data_resp = requests.post(
        f"{BASE_URL}/openapi/getPowerStationRealTimeData",
        headers={"Authorization": f"Bearer {token}"},
        json={"appkey": APP_KEY, "ps_id": PLANT_ID},
        timeout=15,
    )
    data_resp.raise_for_status()
    payload = data_resp.json().get("result_data") or {}

    power_kw = float(payload.get("curr_power_kw", 0.0) or 0.0)
    today_kwh = float(payload.get("today_energy_kwh", 0.0) or 0.0)
    return power_kw, today_kwh


def get_sunset(now: datetime.datetime) -> datetime.datetime:
    fallback = now.replace(hour=18, minute=0, second=0, microsecond=0)
    try:
        resp = requests.get(
            "https://api.open-meteo.com/v1/forecast",
            params={
                "latitude": BENGALURU_LAT,
                "longitude": BENGALURU_LON,
                "daily": "sunset",
                "timezone": "Asia/Kolkata",
                "forecast_days": 1,
            },
            timeout=10,
        )
        resp.raise_for_status()
        sunset_raw = resp.json()["daily"]["sunset"][0]
        parsed = datetime.datetime.fromisoformat(sunset_raw)
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=TZ)
        return parsed.astimezone(TZ)
    except Exception:
        return fallback


def load_state(today: str) -> dict:
    default_state = {
        "date": today,
        "first_kw_sent": False,
        "milestone_kw_sent": False,
        "last_hour": -1,
        "last_kwh": 0.0,
        "peak_kw": 0.0,
        "eod_sent": False,
    }
    if os.path.exists(STATE_PATH):
        try:
            with open(STATE_PATH, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict) and loaded.get("date") == today:
                return {**default_state, **loaded}
        except (json.JSONDecodeError, OSError):
            pass
    return default_state


def save_state(state: dict) -> None:
    with open(STATE_PATH, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)
        f.write("\n")


def main() -> None:
    now = datetime.datetime.now(TZ)
    today = now.strftime("%Y-%m-%d")
    state = load_state(today)

    power_kw, today_kwh = fetch_telemetry()
    state["peak_kw"] = max(float(state.get("peak_kw", 0.0)), power_kw)

    sunset_dt = get_sunset(now)

    # 1. First kW milestone
    if power_kw >= FIRST_KW and not state["first_kw_sent"]:
        push(
            "Solar Online",
            f"Crossed {FIRST_KW:g} kW at {now.strftime('%H:%M')} ({power_kw:.2f} kW)",
            priority="high",
        )
        state["first_kw_sent"] = True

    # 2. Second milestone (default 10 kW)
    if power_kw >= MILESTONE_KW and not state["milestone_kw_sent"]:
        push(
            f"Solar {MILESTONE_KW:g} kW",
            f"Hit {power_kw:.2f} kW at {now.strftime('%H:%M')}",
            priority="default",
        )
        state["milestone_kw_sent"] = True

    # 3. Hourly digest before sunset
    if now < sunset_dt and now.hour != state["last_hour"] and 6 <= now.hour <= 19:
        delta = max(0.0, today_kwh - float(state["last_kwh"]))
        push(
            f"Solar {now.hour:02d}:00",
            f"Now: {power_kw:.2f} kW | +{delta:.2f} kWh this hr | Total: {today_kwh:.2f} kWh",
        )
        state["last_hour"] = now.hour
        state["last_kwh"] = today_kwh

    # 4. Sunset summary + estimated revenue
    if now >= sunset_dt and not state["eod_sent"]:
        est_revenue = today_kwh * TARIFF_PER_KWH
        push(
            "Solar Sunset Summary",
            (
                f"Sunset: {sunset_dt.strftime('%H:%M')} IST\n"
                f"Total: {today_kwh:.2f} kWh | Peak: {state['peak_kw']:.2f} kW\n"
                f"Est. revenue (@ ₹{TARIFF_PER_KWH:.2f}/kWh): ₹{est_revenue:.2f}"
            ),
            priority="low",
        )
        state["eod_sent"] = True

    save_state(state)


if __name__ == "__main__":
    main()
