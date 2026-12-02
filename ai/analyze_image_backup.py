import requests
import base64
import json
import os

path = "ramp.png"

with open(path, "rb") as f:
    img = base64.b64encode(f.read()).decode("utf-8")

prompt = """
You are an accessibility image analysis assistant for AccessPath.

Analyze the uploaded image for pedestrian accessibility.

The system supports exactly three user groups:
1. wheelchair_users
2. blind_people
3. other_disabilities

IMPORTANT ANALYSIS RULES:

1. Only describe objects and conditions that are visibly supported by the image.
2. Do not invent measurements, widths, slopes, distances, or surface conditions.
3. Do not assume that a ramp, elevator, accessible entrance, or alternative route does not exist just because it is not visible.
4. Say "not visible in this image" instead of claiming something does not exist.
5. Do not classify a passage as narrow without reliable visual evidence or measurement.
6. Do not assume tactile paving is absent outside the visible area.
7. Clearly distinguish confirmed observations from uncertain conclusions.
8. When additional information is needed, set verification_required to true and explain what needs checking.
9. Evaluate the impact separately for each of the three user groups.
10. Do not assume an obstacle affects all user groups equally.

USER GROUP GUIDANCE:

- wheelchair_users: Consider stairs, steps, ramps, slopes, surface conditions, and physical barriers.
- blind_people: Consider stairs, unexpected obstacles, tactile paving, warning indicators, and navigation hazards. Do not assume missing tactile paving unless clearly visible.
- other_disabilities: Consider obstacles affecting people using walkers, crutches, or people with limited mobility or difficulty climbing stairs.

SEVERITY:
- high: A clearly visible obstacle that creates a major accessibility barrier.
- medium: A visible obstacle that may make navigation difficult.
- low: A minor accessibility concern.
- unknown: Evidence is insufficient to determine severity.

Return valid JSON using exactly this structure:

{
  "detected_objects": [],
  "description": "",
  "obstacles": [
    {
      {
  "type": "",
  "severity": "unknown",
  "evidence": "",
  "confidence": "low",
  "affected_users": [],
  "verification_required": true,
  "verification_note": ""
}
{
  "detected_objects": [],
  "description": "",
  "obstacles": [
    {
      "type": "",
      "severity": "unknown",
      "evidence": "",
      "confidence": "low",
      "affected_users": [],
      "verification_required": true,
      "verification_note": ""
    }
  ],
  "accessibility_impact": {
    "wheelchair_users": {
      "affected": true,
      "impact": ""
    },
    "blind_people": {
      "affected": true,
      "impact": ""
    },
    "other_disabilities": {
      "affected": true,
      "impact": ""
    }
  }
}"type": "",
      "severity": "unknown",
      "affected_users": [],
      "verification_required": true,
      "verification_note": ""
    }
  ],
  "accessibility_impact": {
    "wheelchair_users": {
      "affected": true,
      "impact": ""
    },
    "blind_people": {
      "affected": true,
      "impact": ""
    },
    "other_disabilities": {
      "affected": true,
      "impact": ""
    }
  }
}

ADDITIONAL RULES:

- affected_users may only contain wheelchair_users, blind_people, and other_disabilities.
- severity must be low, medium, high, or unknown.
- verification_required must be a boolean.
- affected must be a boolean.
- If an impact is uncertain, explain the uncertainty in the impact text and require verification.
- Do not create an obstacle based only on an assumption.
- Do not claim that an alternative accessible route is unavailable unless the image provides direct evidence.
- Return JSON only. Do not include Markdown or explanations outside the JSON.
"""

response = requests.post(
    "http://localhost:11434/api/generate",
    json={
        "model": "qwen3.5:4b",
        "prompt": prompt,
        "images": [img],
        "format": "json",
        "stream": False
    }
)

response.raise_for_status()

result = json.loads(response.json()["response"])

with open("ai_result.json", "w", encoding="utf-8") as f:
    json.dump(result, f, indent=2, ensure_ascii=False)

print("Analysis completed!")
print("JSON saved to:", os.path.abspath("ai_result.json"))
print(json.dumps(result, indent=2, ensure_ascii=False))
