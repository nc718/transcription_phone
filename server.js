const path = require('node:path');
const fs = require('node:fs/promises');
const express = require('express');
const { GoogleGenAI } = require('@google/genai');
const { AlignmentType, Document, HeadingLevel, Packer, Paragraph } = require('docx');

const PORT = Number(process.env.PORT || 3000);
const YEMOT_TOKEN = process.env.YEMOT_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const TRANSCRIPTS_DIR = path.resolve(process.env.TRANSCRIPTS_DIR || path.join(__dirname, 'transcripts'));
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

function parseRecordingPath(value) {
  const file = getSingleQueryValue(value, 'ApiFile');
  if (
    file.startsWith('/') ||
    file.includes('\\') ||
    /[\u0000-\u001f]/.test(file) ||
    file.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new Error('Invalid ApiFile path');
  }
  return file;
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

function getSourcePath(recordingPath) {
  return `ivr2:${recordingPath}`;
}

function yemotApiUrl(endpoint, parameters) {
  const url = new URL(`https://www.call2all.co.il/ym/api/${endpoint}`);
  url.searchParams.set('token', YEMOT_TOKEN);
  for (const [key, value] of Object.entries(parameters)) {
    url.searchParams.set(key, value);
  }
  return url;
}

async function downloadRecording(recordingPath) {
  const response = await fetch(
    yemotApiUrl('DownloadFile', { path: getSourcePath(recordingPath) }),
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

async function copyRecording(recordingPath, target) {
  const response = await fetch(
    yemotApiUrl('FileAction', {
      action: 'copy',
      what: getSourcePath(recordingPath),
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

async function saveTranscript(transcript, username, listAllInformationId, timestamp) {
  const userDirectory = path.join(
    TRANSCRIPTS_DIR,
    `${username}_${listAllInformationId}`
  );
  await fs.mkdir(userDirectory, { recursive: true });

  const document = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            text: 'תמלול הקלטה',
            heading: HeadingLevel.HEADING_1,
            alignment: AlignmentType.RIGHT
          }),
          new Paragraph({
            text: `שם משתמש: ${username}`,
            alignment: AlignmentType.RIGHT
          }),
          new Paragraph({
            text: `זמן: ${timestamp}`,
            alignment: AlignmentType.RIGHT
          }),
          ...transcript.split(/\r?\n/).map((line) => new Paragraph({
            text: line || ' ',
            alignment: AlignmentType.RIGHT
          }))
        ]
      }
    ]
  });

  const filePath = path.join(userDirectory, `${username}_${timestamp}.docx`);
  await fs.writeFile(filePath, await Packer.toBuffer(document));
}

function reportFailure(stage, error) {
  const errorType = error instanceof Error ? error.name : 'UnknownError';
  console.error(JSON.stringify({ event: 'recording_job_failure', stage, errorType }));
}

async function processRecording({ recordingPath, listAllInformationId, username, timestamp }) {
  const extension = path.extname(recordingPath);
  const primaryCopyTask = copyRecording(
    recordingPath,
    `ivr2:2/ListAllInformation/${listAllInformationId}`
  ).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error })
  );

  const transcriptionTask = (async () => {
    const { audio, mimeType } = await downloadRecording(recordingPath);
    const transcript = await transcribeAudio(audio, mimeType);
    await saveTranscript(transcript, username, listAllInformationId, timestamp);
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
    reportFailure('transcribe_or_save_docx', transcriptionResult.error);
  }

  if (copyResult.ok && transcriptionResult.ok) {
    console.info(JSON.stringify({ event: 'recording_job_completed' }));
    return;
  }

  try {
    await copyRecording(
      recordingPath,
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
      recordingPath: parseRecordingPath(request.query.ApiFile),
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
