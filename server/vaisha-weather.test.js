'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {extractWeather}=require('./vaisha-weather');
const now=Date.parse('2026-12-06T18:00:00Z'),url='https://example.com/weather';
const weather={units:'celsius',city:'Chennai, India',observedAt:'2026-12-06T18:00',condition:'clear',temperature:27,high:31,low:22,rain:0,wind:19,humidity:70,sunset:'17:42',sourceUrl:url,hours:[{time:'2026-12-06T19:00',temperature:26,condition:'clear'}]};
const block=value=>'```vaisha-weather\n'+JSON.stringify(value)+'\n```';
test('weather cards require a recent observation and an actually retrieved source',()=>{
 const card=extractWeather(block(weather),new Set([url]),now);assert.equal(card.temperature,27);assert.equal(card.hours.length,1);assert.equal(card.sourceUrl,url);assert.equal(card.rain,0);
 for(const extra of [{units:'fahrenheit'},{temperature:100},{observedAt:'2024-12-06T18:00'},{sourceUrl:'https://unretrieved.example/weather'},{sourceUrl:'javascript:alert(1)'},{condition:'unknown'}])assert.equal(extractWeather(block({...weather,...extra}),new Set([url]),now),null);
 assert.equal(extractWeather(block(weather),new Set(),now),null);
 assert.equal(extractWeather('```vaisha-weather\n{bad}\n```',new Set([url]),now),null);
});
test('weather cards omit unsupported fields and never retain arbitrary model data',()=>{
 const card=extractWeather(block({...weather,high:20,low:30,rain:120,humidity:null,wind:-1,secret:'do not retain',hours:[{time:'2026-12-06T17:00',temperature:26,condition:'clear'},{time:'2026-12-06T19:00',temperature:26,condition:'clear'}]}),new Set([url]),now);
 assert.equal(card.high,null);assert.equal(card.low,null);assert.equal(card.rain,null);assert.equal(card.wind,null);assert.equal(card.hours.length,1);assert.equal(card.secret,undefined);
});
