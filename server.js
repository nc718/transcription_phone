const path = require('node:path');
const express = require('express');
const { GoogleGenAI } = require('@google/genai');

const PORT = Number(process.env.PORT || 3000);
const YEMOT_TOKEN = process.env.YEMOT_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const MAX_INLINE_AUDIO_BYTES = 18 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;

if (!YEMOT_TOKEN) {
  throw new Error('Missing required environment variable: YEMOT_TOKEN');
}
if (!GEMINI_API_KEY) {
  throw new Error('Missing required environment variable: GEMINI_API_KEY');
}

const gemini = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
const app = express();
app.disable('x-powered-by');

function getSingleQueryValue(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Missing or invalid ${name}`);
  }
  return value.trim();
}

function getIsraelTimestamp(date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jerusalem',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      fractionalSecondDigits: 3,
      hourCycle: 'h23'
    }).formatToParts(date).map(({ type, value }) => [type, value])
  );
  return `${parts.year}-${parts.month}-${parts.day}_${parts.hour}-${parts.minute}-${parts.second}-${parts.fractionalSecond}`;
}

function validateRecordingPath(file, parameterName, allowLeadingSlash = false) {
  const pathValue = allowLeadingSlash ? file.slice(1) : file;
  if (
    (!allowLeadingSlash && file.startsWith('/')) ||
    file.includes('\\') ||
    /[\u0000-\u001f]/.test(file) ||
    pathValue === '' ||
    pathValue.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`Invalid ${parameterName} path`);
  }
  return file;
}

function parseRecordingSource(query) {
  const hasApiFile = Object.prototype.hasOwnProperty.call(query, 'ApiFile');
  const hasWhat = Object.prototype.hasOwnProperty.call(query, 'what');
  if (hasApiFile === hasWhat) {
    throw new Error('Provide exactly one of ApiFile or what');
  }

  const parameterName = hasApiFile ? 'ApiFile' : 'what';
  const value = getSingleQueryValue(query[parameterName], parameterName);
  if (hasApiFile) {
    const recordingPath = validateRecordingPath(value, parameterName);
    return {
      sourcePath: `ivr2:${recordingPath}`,
      recordingPath
    };
  }

  if (!value.startsWith('ivr2:/')) {
    throw new Error('what must be a full path beginning with ivr2:/');
  }
  const recordingPath = validateRecordingPath(
    value.slice('ivr2:'.length),
    parameterName,
    true
  );
  return {
    sourcePath: `ivr2:${recordingPath}`,
    recordingPath
  };
}

function parseListAllInformationId(value) {
  const enterId = getSingleQueryValue(value, 'ApiEnterID');
  const match = /^list_all_information-(\d+)$/.exec(enterId);
  if (!match) {
    throw new Error('ApiEnterID must have the format list_all_information-<digits>');
  }
  return match[1];
}

function safeFilenamePart(value, parameterName, maxLength) {
  const cleaned = getSingleQueryValue(value, parameterName)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\.+/g, '_')
    .replace(/[. ]+$/g, '')
    .slice(0, maxLength);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid ${parameterName}`);
  }
  return cleaned;
}

function getAudioMimeType(recordingPath, contentType) {
  const extension = path.extname(recordingPath).toLowerCase();
  const knownTypes = {
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4',
    '.mp3': 'audio/mpeg',
    '.mpga': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.wav': 'audio/wav',
    '.webm': 'audio/webm',
    '.3gp': 'audio/3gpp'
  };
  if (knownTypes[extension]) {
    return knownTypes[extension];
  }

  const normalizedContentType = (contentType || '').split(';')[0].trim().toLowerCase();
  if (normalizedContentType === 'audio/x-wav') {
    return 'audio/wav';
  }
  if (normalizedContentType.startsWith('audio/')) {
    return normalizedContentType;
  }
  throw new Error('Could not determine the recording audio format');
}

function yemotApiUrl(endpoint, parameters) {
  const url = new URL(`https://www.call2all.co.il/ym/api/${endpoint}`);
  url.searchParams.set('token', YEMOT_TOKEN);
  for (const [key, value] of Object.entries(parameters)) {
    url.searchParams.set(key, value);
  }
  return url;
}

async function downloadRecording(sourcePath, recordingPath) {
  const response = await fetch(
    yemotApiUrl('DownloadFile', { path: sourcePath }),
    { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
  );
  if (!response.ok) {
    throw new Error(`Yemot DownloadFile returned HTTP ${response.status}`);
  }

  const contentType = response.headers.get('content-type') || '';
  if (contentType.toLowerCase().includes('application/json')) {
    const body = await response.json();
    throw new Error(body.message || body.responseStatus || 'Yemot returned an API error');
  }

  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length === 0) {
    throw new Error('Yemot returned an empty recording');
  }
  if (audio.length > MAX_INLINE_AUDIO_BYTES) {
    throw new Error(`Recording exceeds the ${MAX_INLINE_AUDIO_BYTES}-byte Gemini inline limit`);
  }

  return {
    audio,
    mimeType: getAudioMimeType(recordingPath, contentType)
  };
}

async function copyRecording(sourcePath, target) {
  const response = await fetch(
    yemotApiUrl('FileAction', {
      action: 'copy',
      what: sourcePath,
      target
    }),
    { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
  );
  if (!response.ok) {
    throw new Error(`Yemot FileAction returned HTTP ${response.status}`);
  }

  const result = await response.json();
  if (result.responseStatus && result.responseStatus !== 'OK') {
    throw new Error(result.message || `Yemot FileAction status: ${result.responseStatus}`);
  }
}

async function transcribeAudio(audio, mimeType) {
  const response = await gemini.models.generateContent({
    model: GEMINI_MODEL,
    contents: [
      {
        parts: [
          {
            text: 'Transcribe the audio verbatim. Return only the spoken words, in the language spoken. Do not summarize or add commentary.'
          },
          {
            inlineData: {
              mimeType,
              data: audio.toString('base64')
            }
          }
        ]
      }
    ]
  });

  const transcript = response.text?.trim();
  if (!transcript) {
    throw new Error('Gemini returned an empty transcription');
  }
  return transcript;
}

async function saveTranscript(transcript, listAllInformationId) {
  const response = await fetch('https://www.call2all.co.il/ym/api/UploadTextFile', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      token: YEMOT_TOKEN,
      what: `ivr2:/22/${listAllInformationId}.tts`,
      contents: transcript
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) {
    throw new Error(`Yemot UploadTextFile returned HTTP ${response.status}`);
  }

  const result = await response.json();
  if (result.responseStatus !== 'OK') {
    throw new Error(result.message || `Yemot UploadTextFile status: ${result.responseStatus}`);
  }
}

function reportFailure(stage, error) {
  const errorType = error instanceof Error ? error.name : 'UnknownError';
  console.error(JSON.stringify({ event: 'recording_job_failure', stage, errorType }));
}

async function processRecording({ sourcePath, recordingPath, listAllInformationId, username, timestamp }) {
  const extension = path.extname(recordingPath);
  const primaryCopyTask = copyRecording(
    sourcePath,
    `ivr2:2/ListAllInformation/${listAllInformationId}`
  ).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error })
  );

  const transcriptionTask = (async () => {
    const { audio, mimeType } = await downloadRecording(sourcePath, recordingPath);
    const transcript = await transcribeAudio(audio, mimeType);
    await saveTranscript(transcript, listAllInformationId);
    return { ok: true };
  })().then(
    (result) => result,
    (error) => ({ ok: false, error })
  );

  const [copyResult, transcriptionResult] = await Promise.all([
    primaryCopyTask,
    transcriptionTask
  ]);

  if (!copyResult.ok) {
    reportFailure('copy_to_list_all_information_folder', copyResult.error);
  }
  if (!transcriptionResult.ok) {
    reportFailure('transcribe_or_save_tts', transcriptionResult.error);
  }

  if (copyResult.ok && transcriptionResult.ok) {
    console.info(JSON.stringify({ event: 'recording_job_completed' }));
    return;
  }

  try {
    await copyRecording(
      sourcePath,
      `ivr2:9/${username}${timestamp}${extension}`
    );
    console.info(JSON.stringify({ event: 'recording_job_fallback_copy_completed' }));
  } catch (error) {
    reportFailure('fallback_copy_to_folder_9', error);
  }
}

app.get('/', (request, response) => {
  const timestamp = getIsraelTimestamp();
  let job;
  try {
    job = {
      ...parseRecordingSource(request.query),
      listAllInformationId: parseListAllInformationId(request.query.ApiEnterID),
      username: safeFilenamePart(request.query.ApiEnterIDName, 'ApiEnterIDName', 100),
      timestamp
    };
  } catch (error) {
    response.status(400).type('text/plain').send(error.message);
    return;
  }

  void processRecording(job).catch((error) => {
    reportFailure('unexpected_background_error', error);
  });

  response.status(200).type('text/plain').send('id_list_message=f-ok');
});

app.listen(PORT, () => {
  console.info(`Yemot transcription API listening on port ${PORT}`);
});
