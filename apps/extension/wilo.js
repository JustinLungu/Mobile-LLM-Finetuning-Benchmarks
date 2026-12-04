// Small helpers shared by the background script: the watched sites, the clock
// text the prompts use, and the model list. The prompts themselves live in
// extract.js and writer.js, and the decisions in policy.js.

import { CONFIG } from "./generated/config.js";

export const SITES = {
  "www.instagram.com": "Instagram",
  "www.youtube.com": "YouTube",
  "www.tiktok.com": "TikTok",
  "x.com": "X",
  "www.reddit.com": "Reddit",
  "www.facebook.com": "Facebook",
};

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function dayTime(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${DAYS[date.getDay()]} ${hh}:${mm}`;
}

export function modelByKey(key) {
  return CONFIG.models.find((m) => m.key === key) || CONFIG.models.find((m) => m.key === CONFIG.defaultModel);
}
