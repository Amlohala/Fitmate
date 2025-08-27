const functions = require("firebase-functions");
const admin = require("firebase-admin");

admin.initializeApp();

// Choose a good instruct model available on Hugging Face Inference API:
const HF_MODEL = "mistralai/Mistral-7B-Instruct-v0.3";

exports.makePlan = functions.https.onCall(async (data, context) => {
  try {
    if (!context.auth) {
      throw new functions.https.HttpsError("unauthenticated", "Sign in required");
    }

    const hfKey = functions.config().hf?.key;
    if (!hfKey) {
      throw new functions.https.HttpsError("failed-precondition", "Missing HF token config.");
    }

    const messages = Array.isArray(data?.messages) ? data.messages.slice(-10) : [];
    const uid = context.auth.uid;

    // Load user profile (metrics) if present
    const snap = await admin.firestore().doc(`users/${uid}`).get();
    const profile = snap.exists ? (snap.data().profile || {}) : {};

    // System prompt: tell model to ALWAYS return JSON
    const system = `
You are FitMate Coach. You must output strict JSON.
Ask brief follow-ups until you have: days/week, home/gym & equipment, constraints/injuries, diet style, dislikes, target calories (estimate from metrics if missing), and goal (fat loss / muscle gain / maintain).
When enough info is gathered, return a complete plan with:
{
  "reply": "one short confirmation or next question if more info needed",
  "plan": {
    "summary": "1–2 lines",
    "daily_calories": number,
    "macros": {"protein":"120g","carbs":"220g","fat":"70g"},
    "days": [{"day":"Mon","workout":"Push – 45 min (Bench 4x6, OHP 3x8, ...)"}, ...],
    "meals": [{"title":"Breakfast","details":"Greek yogurt + oats + berries"}, ...],
    "notes": "Progression, substitutions, injury-safe tips"
  }
}
If more info is needed, set "plan": null and use "reply" to ask the next most relevant question.
Use these known user metrics if available: ${JSON.stringify(profile)}
Respond ONLY with JSON (no backticks, no prose).
`.trim();

    // Build a single prompt for HF text-generation-inference style
    // Many HF instruct models accept conversational prompts; we’ll embed Q/A.
    const userBlock = `
Conversation (last messages):
${messages.map((m, i) => `${i+1}. ${m}`).join("\n")}
`.trim();

    const fullPrompt = `${system}\n\n${userBlock}`;

    // Call Hugging Face Inference API (text generation)
    const response = await fetch(`https://api-inference.huggingface.co/models/${encodeURIComponent(HF_MODEL)}`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${hfKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        inputs: fullPrompt,
        parameters: {
          max_new_tokens: 800,
          temperature: 0.7,
          return_full_text: false
        }
      })
    });

    if (!response.ok) {
      const text = await response.text();
      console.error("HF error:", response.status, text);
      throw new functions.https.HttpsError("internal", `HF API error ${response.status}`);
    }

    const dataJson = await response.json();
    // HF returns an array like [{generated_text: "..."}] for text generation
    const generated = Array.isArray(dataJson) ? dataJson[0]?.generated_text : dataJson?.generated_text || "";

    // Try to parse strict JSON
    let result;
    try {
      result = JSON.parse(generated);
    } catch {
      // Fallback: attempt to extract a JSON block
      const match = generated.match(/\{[\s\S]*\}$/);
      if (match) {
        result = JSON.parse(match[0]);
      } else {
        throw new Error("Model did not return valid JSON.");
      }
    }

    return result;
  } catch (err) {
    console.error(err);
    if (err instanceof functions.https.HttpsError) throw err;
    throw new functions.https.HttpsError("internal", err.message || "Unknown error");
  }
});
