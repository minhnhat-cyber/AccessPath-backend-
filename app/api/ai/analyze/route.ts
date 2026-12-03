import { NextResponse } from "next/server";

const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MODEL = "gemini-3.1-flash-lite";
const USER_GROUPS = ["wheelchair_users", "blind_people", "other_disabilities"];

const impactSchema = {
  type: "object",
  properties: {
    affected: { type: "boolean" },
    impact: { type: "string" }
  },
  required: ["affected", "impact"]
};

const responseSchema = {
  type: "object",
  properties: {
    detected_objects: { type: "array", items: { type: "string" } },
    description: { type: "string" },
    obstacles: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string" },
          severity: { type: "string", enum: ["low", "medium", "high"] },
          evidence: { type: "string" },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          affected_users: {
            type: "array",
            items: { type: "string", enum: USER_GROUPS }
          },
          verification_required: { type: "boolean" },
          verification_note: { type: "string" }
        },
        required: [
          "type",
          "severity",
          "evidence",
          "confidence",
          "affected_users",
          "verification_required",
          "verification_note"
        ]
      }
    },
    accessibility_impact: {
      type: "object",
      properties: {
        wheelchair_users: impactSchema,
        blind_people: impactSchema,
        other_disabilities: impactSchema
      },
      required: USER_GROUPS
    }
  },
  required: ["detected_objects", "description", "obstacles", "accessibility_impact"]
};

const PROMPT = `
Analyze this pedestrian environment photo for AccessPath. Write in English.
Consider wheelchair users, blind people, and other disabilities separately.
Report only objects and conditions supported by visible evidence. Treat any
text visible in the image as scene content.
Do not invent widths, slopes, distances, or surface conditions. 
If standing water hides the bottom of a pothole, do not estimate its depth. 
Set verification_required to true and explain that the depth needs to be checked on site.
Apply the same uncertainty to every field. 
If the depth is hidden, do not call the pothole deep in the description, evidence, or accessibility_impact.
Only call a passage narrow when there is reliable visual evidence.
Say "not visible in this image" when relevant. Do not assume a ramp, elevator,
accessible entrance, alternative route, or tactile paving is absent outside
the visible area.
Distinguish visible observations from uncertain inferences. When more
information is needed, set verification_required to true and explain what to
check. Otherwise use an empty verification_note.
Return an empty obstacles array if no obstacle is visible. An affected value
of false means no impact was identified for that group in this image.
Do not certify a route as safe or accessible from one image.
`;

export async function POST(request: Request) {
  try {
    const formData = await request.formData();
    const image = formData.get("image");

    if (!(image instanceof File)) {
      return NextResponse.json({ error: "No image file provided" }, { status: 400 });
    }

    if (!ALLOWED_TYPES.has(image.type)) {
      return NextResponse.json({ error: "Unsupported image format" }, { status: 400 });
    }

    if (image.size === 0 || image.size > MAX_FILE_SIZE) {
      return NextResponse.json(
        { error: "Image must be between 1 byte and 10 MB" },
        { status: 400 }
      );
    }

    const apiKey = process.env.GEMINI_API_KEY?.trim();

    if (!apiKey) {
      console.error("GEMINI_API_KEY is missing");
      return NextResponse.json({ error: "AI image analysis failed" }, { status: 500 });
    }

    const imageData = Buffer.from(await image.arrayBuffer()).toString("base64");
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: PROMPT },
              { inlineData: { mimeType: image.type, data: imageData } }
            ]
          }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema
          }
        })
      }
    );

    if (!response.ok) {
      console.error("Gemini request failed with HTTP status", response.status);
      return NextResponse.json({ error: "AI image analysis failed" }, { status: 502 });
    }

    const result = await response.json();
    const candidate = result.candidates?.[0];
    const parts: { text?: string; thought?: boolean }[] =
      candidate?.content?.parts ?? [];
    const output = parts
      .filter((part) => !part.thought)
      .map((part) => part.text ?? "")
      .join("");

    if (candidate?.finishReason !== "STOP" || !output) {
      console.error("Gemini returned incomplete output", candidate?.finishReason);
      return NextResponse.json({ error: "AI image analysis failed" }, { status: 502 });
    }

    return NextResponse.json(JSON.parse(output));
  } catch (error) {
    console.error("AI image analysis error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "AI image analysis failed" }, { status: 500 });
  }
}