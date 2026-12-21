// 语音转文字：飞书语音是 Ogg Opus，解成 PCM 后交给本机的 SenseVoice 模型（sherpa-onnx）。
import { UserError, root } from "../config.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { OggOpusDecoder } from "ogg-opus-decoder";

const DIR = join(root, "asr") + "/";
let recognizer: Promise<any> | undefined;

async function load(): Promise<any> {
  const model = DIR + "model.int8.onnx";
  if (!existsSync(model))
    throw new UserError("这台机器没装语音识别模型，转不了文字（见 scripts/fetch-asr-model.sh）");
  // 用到语音时才加载原生模块和模型
  const { default: sherpa } = await import("sherpa-onnx-node");
  return sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model, useInverseTextNormalization: 1 },
      tokens: DIR + "tokens.txt",
      numThreads: 2,
    },
  });
}

export async function transcribe(ogg: Buffer): Promise<string> {
  // 加载失败（比如还没装模型）不缓存，装好后不用重启
  recognizer ??= load().catch((e) => {
    recognizer = undefined;
    throw e;
  });
  const rec = await recognizer;
  const decoder = new OggOpusDecoder();
  await decoder.ready;
  const { channelData, sampleRate } = await decoder.decodeFile(new Uint8Array(ogg));
  decoder.free();
  const stream = rec.createStream();
  stream.acceptWaveform({ sampleRate, samples: channelData[0] }); // 采样率和模型不同时 sherpa-onnx 自己重采样
  await rec.decodeAsync(stream);
  return rec.getResult(stream).text.trim();
}
