// 看图功能试跑（不是准确率评测）。用法：node bench/vision-smoke.ts 图片.png
import { readFileSync } from 'node:fs';
import { imageFromBody } from '../src/adapters/http.ts';
import { imageMessages } from '../src/decide.ts';
import { OpenAIModel } from '../src/model.ts';

const model = new OpenAIModel(process.env.MODEL_BASE_URL || 'http://127.0.0.1:8000/v1', process.env.MODEL_NAME!, process.env.MODEL_API_KEY);
const { event, url } = imageFromBody({ device: 'cam', image: readFileSync(process.argv[2]).toString('base64') });
const reply = await model.complete({ messages: imageMessages(event, url), maxTokens: 100 });
console.log(JSON.stringify({ text: reply.text, promptTokens: reply.promptTokens, ms: Math.round(reply.totalMs) }));
