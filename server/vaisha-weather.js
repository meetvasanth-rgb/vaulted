'use strict';
const WEATHER_INSTRUCTIONS = `For weather questions, verify the requested city and timeframe with web search. Use Celsius unless the user asks otherwise. Give a direct, practical summary, normally under 120 words for today's weather; do not dump a week or a long hourly list unless requested. Do not add unsourced climate claims or boilerplate advice to check another service. If retrieved sources provide current local conditions, you may append one fenced block named vaisha-weather with JSON: {"units":"celsius","city":"City, country","observedAt":"YYYY-MM-DDTHH:mm","condition":"clear|partly_cloudy|cloudy|rain|thunderstorm|snow|fog","temperature":27,"high":31,"low":22,"rain":0,"wind":19,"humidity":70,"sunset":"17:42","sourceUrl":"exact URL of a retrieved source","hours":[{"time":"YYYY-MM-DDTHH:mm","temperature":27,"condition":"clear"}]}. Only include verified values from retrieved sources, never guesses. wind is km/h and rain is percentage chance. Optional values must be null if unavailable. Include at most six hourly points. The card source must be a source you actually retrieved. observedAt must be the observation's local timestamp, not an invented current time. If no timestamp or reliable data is available, omit the card and explain uncertainty briefly. Always include a useful plain-language answer outside the block. Do not mention JSON or the rendering format to the user.`;
function canonical(url) {
  try {const u=new URL(url);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||url.length>2048)return null;u.hash='';for(const k of [...u.searchParams.keys()])if(k.startsWith('utm_'))u.searchParams.delete(k);return u.href;}catch(_){return null;}
}
function extractWeather(text,sourceUrls,now=Date.now()) {
 const match=/```vaisha-weather\s*\n([\s\S]*?)```/.exec(text);if(!match)return null;
 let value;try{value=JSON.parse(match[1]);}catch(_){return null;}
 if(!value||value.units!=='celsius'||typeof value.city!=='string'||!value.city.trim()||value.city.length>100||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value.observedAt||''))return null;
 const date=Date.parse(value.observedAt+'Z');if(!Number.isFinite(date)||Math.abs(now-date)>36*3600000)return null;
 const conditions=new Set(['clear','partly_cloudy','cloudy','rain','thunderstorm','snow','fog']);
 const number=(v,min,max)=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max?v:null;
 const temperature=number(value.temperature,-90,65);if(temperature===null||!conditions.has(value.condition))return null;
 const source=canonical(value.sourceUrl||'');if(!source||![...sourceUrls].some(url=>canonical(url)===source))return null;
 const hours=(Array.isArray(value.hours)?value.hours:[]).slice(0,6).filter(h=>h&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(h.time||'')&&Number.isFinite(Date.parse(h.time+'Z'))&&h.time>=value.observedAt&&Date.parse(h.time+'Z')-date<=48*3600000&&number(h.temperature,-90,65)!==null&&conditions.has(h.condition)).map(h=>({time:h.time,temperature:h.temperature,condition:h.condition})).sort((a,b)=>a.time.localeCompare(b.time));
 let high=number(value.high,-90,65),low=number(value.low,-90,65);if(high!==null&&low!==null&&high<low){high=null;low=null;}
 return {city:value.city.trim(),observedAt:value.observedAt,condition:value.condition,temperature,high,low,rain:number(value.rain,0,100),wind:number(value.wind,0,400),humidity:number(value.humidity,0,100),sunset:/^\d{2}:\d{2}$/.test(value.sunset||'')?value.sunset:null,sourceUrl:source,hours};
}
module.exports={WEATHER_INSTRUCTIONS,extractWeather};
