import express from "express";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import { Agent, setGlobalDispatcher } from "undici";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from the exact same folder as server.js
const envResult = dotenv.config({
  path: path.join(__dirname, ".env"),
  override: true
});
if (envResult.error) {
  console.log(
    `WARNING: Could not load .env file from ${__dirname}: ${envResult.error.message}`
  );
}

// Increase Network Timeout
setGlobalDispatcher(
  new Agent({
    headersTimeout: 120000,
    bodyTimeout: 300000
  })
);

const app = express();
const PORT = process.env.PORT || 3000;

const primaryModel =
  (process.env.GEMINI_MODEL || "gemini-3.8-flash").trim() || "gemini-3.8-flash";

// Gemini Models (unique list of active fallback models)
const MODELS = Array.from(
  new Set([
    primaryModel,
    "gemini-3.5-flash-lite",
    "gemini-3.6-flash",
    "gemini-3.8-flash",
    "gemini-flash-latest"
  ])
);

const apiKey = (process.env.GEMINI_API_KEY || "").trim();

// Check API Key
if (
  !apiKey ||
  apiKey === "PASTE_YOUR_GEMINI_API_KEY_HERE" ||
  apiKey === "YOUR_NEW_GEMINI_API_KEY"
) {
  console.log("ERROR: Please add a valid Gemini API Key in .env file.");
  process.exit(1);
}

// Connect Gemini AI
const ai = new GoogleGenAI({ apiKey });

// Chatbot Instructions
const systemPrompt = `
You are CareerMate AI, a helpful career and placement assistant for college students.

Help students with:
- Career guidance
- Resume preparation
- Interview questions and answers
- Aptitude and reasoning practice
- Technical skills and learning roadmaps

Instructions:
- Use simple English.
- Reply in Gujarati if the student asks in Gujarati.
- Give short answers with examples.
- Use headings and bullet points when needed.
- Do not promise jobs or placements.
- Do not invent job vacancies or salary details.
`;

const MAX_ATTEMPTS_PER_MODEL = 2;
const RETRY_DELAY_MS = 1000;

const TRANSIENT_STATUS_CODES = new Set([408, 500, 502, 503, 504]);
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET"
]);

function getErrorStatus(error) {
  if (Number.isInteger(error?.status)) return error.status;
  if (Number.isInteger(error?.statusCode)) return error.statusCode;
  if (Number.isInteger(error?.code)) return error.code;

  const message = String(error?.message || "");
  if (/\b503\b|UNAVAILABLE|high demand|overloaded/i.test(message)) return 503;
  if (/\b429\b|RESOURCE_EXHAUSTED|quota/i.test(message)) return 429;
  return null;
}

function isTemporaryNetworkError(error) {
  const code = String(error?.code || error?.cause?.code || "").toUpperCase();
  if (TRANSIENT_NETWORK_CODES.has(code)) return true;

  const message = String(error?.message || "").toLowerCase();
  const causeMessage = String(error?.cause?.message || "").toLowerCase();
  const combined = `${message} ${causeMessage}`;

  return (
    combined.includes("fetch failed") ||
    combined.includes("timeout") ||
    combined.includes("timed out") ||
    combined.includes("network") ||
    combined.includes("socket hang up") ||
    combined.includes("econnreset") ||
    combined.includes("etimedout")
  );
}

// Automatic Retry + Fallback Function
async function generateWithRetry(message) {
  let lastError;
  const modelStatuses = [];

  for (let i = 0; i < MODELS.length; i++) {
    const model = MODELS[i];
    let lastModelStatus = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt++) {
      try {
        console.log(`Trying Model: ${model} | Attempt: ${attempt}`);

        const config = {
          systemInstruction: systemPrompt,
          maxOutputTokens: 1000
        };
        if (!model.includes("3.5-flash-lite")) {
          config.temperature = 0.5;
        }

        const response = await ai.models.generateContent({
          model: model,
          contents: message,
          config
        });

        const text = response?.text?.trim();
        if (text) {
          console.log(`Gemini response generated successfully using ${model}!`);
          return text;
        }

        throw new Error("Gemini returned an empty response.");
      } catch (error) {
        lastError = error;

        const status = getErrorStatus(error);
        const isNetworkError = isTemporaryNetworkError(error);
        lastModelStatus = status;

        console.log(`Model Error: ${model}`);
        console.log(
          "Status:",
          status ?? error?.code ?? error?.cause?.code ?? "unknown"
        );
        console.log("Message:", error?.message);

        // Fail fast on authentication/authorization errors
        if (status === 401 || status === 403) {
          console.log("Authentication error detected. Stopping retries.");
          throw error;
        }

        // If quota (429) or model unavailable (404), switch model immediately
        if (status === 429) {
          console.log(
            `Quota limit reached (429) on ${model}. Skipping retries for this model.`
          );
          break;
        }

        if (status === 404) {
          console.log(
            `Model ${model} is unavailable or deprecated (404). Skipping retries for this model.`
          );
          break;
        }

        // Retry only temporary server (including 503 high demand) or network errors
        const isTemporary = TRANSIENT_STATUS_CODES.has(status) || isNetworkError;
        if (!isTemporary) {
          break;
        }

        if (attempt < MAX_ATTEMPTS_PER_MODEL) {
          const reason =
            status === 503 ? "high demand (503)" : "temporary error";
          console.log(
            `Retrying ${model} due to ${reason} after ${RETRY_DELAY_MS / 1000} second(s)...`
          );
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        }
      }
    }

    modelStatuses.push(lastModelStatus);

    if (i < MODELS.length - 1) {
      console.log(`Switching to next model (${MODELS[i + 1]})...`);
    }
  }

  const availableStatuses = modelStatuses.filter((status) => status !== 404);
  if (
    availableStatuses.length > 0 &&
    availableStatuses.every((status) => status === 503)
  ) {
    const busyError = new Error(
      "All available Gemini models are currently experiencing high demand (503). Please try again in a few moments."
    );
    busyError.status = 503;
    busyError.allModelsFailedWith503 = true;
    throw busyError;
  }

  if (
    availableStatuses.length > 0 &&
    availableStatuses.every((status) => status === 429)
  ) {
    const quotaError = new Error(
      "Quota limit reached (429) across all available Gemini models. Please try again later or use a new API key."
    );
    quotaError.status = 429;
    quotaError.allModelsFailedWith429 = true;
    throw quotaError;
  }

  throw lastError;
}

// Middleware
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Chat API
app.post("/chat", async (req, res) => {
  const message = String(req.body?.message || "").trim();

  if (!message) {
    return res.status(400).json({
      error: "Please enter your question."
    });
  }

  try {
    const reply = await generateWithRetry(message);
    res.json({ reply });
  } catch (error) {
    const status = getErrorStatus(error);
    const isNetwork = isTemporaryNetworkError(error);

    console.log("\n--- GEMINI API ERROR ---");
    console.log(
      "Status:",
      status ?? error?.code ?? error?.cause?.code ?? "unknown"
    );
    console.log("Message:", error?.message);
    console.log("------------------------\n");

    const userMessage =
      error?.allModelsFailedWith429 || status === 429
        ? "Daily free API quota limit reached across available models (429). Please use a new project/account API key or try again later."
        : status === 401 || status === 403
          ? "Invalid or unauthorized API key. Please check your GEMINI_API_KEY in .env."
          : status === 404
            ? "Configured Gemini model was not found or is deprecated. Please update GEMINI_MODEL in .env (for example, gemini-3.8-flash or gemini-3.5-flash-lite)."
            : error?.allModelsFailedWith503 || status === 503
              ? "Gemini AI is currently experiencing high demand across all available models (503). Please wait a few seconds and try again."
              : isNetwork
                ? "Temporary network error while reaching Gemini AI. Please check your internet connection and try again."
                : "CareerMate AI is temporarily unavailable. Please try again after some time.";

    const httpStatus =
      status && Number.isInteger(status) && status >= 400 && status <= 599
        ? status
        : 503;

    res.status(httpStatus).json({
      error: userMessage
    });
  }
});

// Start Server
app.listen(PORT, () => {
  console.log("--------------------------------");
  console.log("CareerMate AI Started Successfully!");
  console.log(`Open: http://localhost:${PORT}`);
  console.log("GEMINI_API_KEY: Loaded from .env");
  console.log("Primary Model:", MODELS[0]);
  console.log("Fallback Models:", MODELS.slice(1).join(", ") || "None");
  console.log("--------------------------------");
});