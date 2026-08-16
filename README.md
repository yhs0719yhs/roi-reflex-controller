# roi-reflex-controller

**English** | [한국어](README.ko.md)

[![npm](https://img.shields.io/npm/v/roi-reflex-controller)](https://www.npmjs.com/package/roi-reflex-controller)
[![license](https://img.shields.io/npm/l/roi-reflex-controller)](./LICENSE)

A safe, low-latency TypeScript control core that combines **ROI-based visual reflexes** with optional **high-level visual reasoning** for Windows desktop automation.

> Instead of turning every frame into text or sending every screenshot to a large model, this package keeps a fast visual loop for objects, motion, colour, shapes, and ROIs. It escalates only unfamiliar, uncertain, or failed states to a high-level reasoner.

## What it does

| Layer | When it runs | Responsibility |
|---|---:|---|
| **Reflex layer** | Every frame or when the screen changes | ROI selection, object tracking, fast decisions, safe reactions |
| **Vision layer** | On change or at a reduced rate | Icon, object, shape, colour, and state detection |
| **Reasoning layer** | New scene, low confidence, or failure | Semantic interpretation, replanning, recovery, and new ROI proposals |
| **Safety gate** | Before every input | Confidence, risk, repeat-limit, and confirmation checks |

## Why ROI first?

ROI stands for **Region of Interest**. It is not OCR and it does not require visible text. A ROI can be recognised through icon templates, object detection, segmentation, contours, colour regions, motion, and spatial relationships.

| Screen situation | Recommended fast signal |
|---|---|
| Fixed toolbar icon | Template matching or a compact detector |
| Moving object | Detector plus a tracker |
| Canvas shape | Colour segmentation, contours, or segmentation |
| Small numeric status | OCR or a numeric classifier on a small ROI only |
| Unfamiliar dialog | High-level visual reasoning with frame history |

## Architecture

```text
Frame source
  └─> Reflex vision (ROI, detection, tracking) ─> Screen state
         ├─ high-confidence reflex policy ─> Action gate ─> Local input bridge
         └─ uncertain / new / failed state ─> High-level reasoner ─> New ROI or action
                                                    └─> Action gate
```

`ReflexController` runs one control loop at a time. This avoids building a stale frame queue, which is important for interactive desktop control where the newest visual state matters most.

## Installation

```bash
npm install roi-reflex-controller
```

> The public npm release is prepared but has not been published yet. Until then, install from this repository or use the source directly.

## Minimal example

The package uses adapter ports so the control logic remains independent from OS-specific capture and input code.

```ts
import {
  ReflexController,
  type FrameSource,
  type ReflexVision,
  type InputExecutor,
} from "roi-reflex-controller";

const frameSource: FrameSource = {
  async nextFrame() {
    // Connect a Windows.Graphics.Capture implementation here.
    return { id: 1, timestampMs: Date.now(), width: 1920, height: 1080, payload: gpuTexture };
  },
};

const reflexVision: ReflexVision = {
  async observe(frame, rois) {
    // Detect only fixed, dynamic, and tracked ROIs relevant to the goal.
    return {
      frameId: frame.id,
      rois,
      objects: [{
        id: "confirm-button",
        label: "confirm_icon",
        bounds: { x: 1640, y: 900, width: 92, height: 48 },
        confidence: 0.97,
      }],
      uncertainty: 0.03,
      changed: true,
      events: ["target_stable"],
    };
  },
};

const controller = new ReflexController({
  goal: "Select the confirmed target only when it is visible.",
  frameSource,
  reflexVision,
  reflexPolicy: {
    propose(observation) {
      const target = observation.objects.find((object) => object.id === "confirm-button");
      if (target?.confidence && target.confidence >= 0.95) {
        return {
          id: `confirm-${observation.frameId}`,
          kind: "click",
          targetObjectId: target.id,
          risk: "low",
          reason: "Target icon is stable at high confidence.",
          expectedEvent: "confirmation_visible",
        };
      }
    },
  },
  input: {
    async execute(action) {
      // Connect an approved local Windows input bridge here.
      console.log("Execute", action);
    },
  },
});

await controller.tick();
```

## Safety model

`ActionGate` blocks input when the screen state is uncertain or the target object confidence is too low. High-risk actions require a `UserConfirmation` implementation. A production input adapter should also verify the expected foreground window, approved click zones, and retry limits.

Do not use this project for anti-cheat evasion, competitive game automation, or non-consensual remote control. It is intended for authorised accessibility assistance, QA automation, offline sandboxes, and testing of applications you own or are allowed to control.

## Windows adapter boundary

This library deliberately separates portable control logic from OS-specific implementations.

| Port | Suggested Windows implementation | Important constraint |
|---|---|---|
| `FrameSource` | `Windows.Graphics.Capture` plus Direct3D textures | Avoid CPU copies and UI-thread inference |
| `ReflexVision` | Compact GPU model with DirectML or WinML | Keep ROIs small and track objects between detections |
| `HighLevelReasoner` | Local or remote vision-language model | Send key frames, crops, and state history only |
| `InputExecutor` | Approved local Windows input bridge | Verify target window, permissions, and safety policy |

## Development

```bash
npm install
npm run check
npm test
npm run build
```

## License

[MIT](./LICENSE)
