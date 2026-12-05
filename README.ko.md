# roi-reflex-controller

[English](README.md) | **한국어**

[![npm](https://img.shields.io/npm/v/roi-reflex-controller)](https://www.npmjs.com/package/roi-reflex-controller)
[![license](https://img.shields.io/npm/l/roi-reflex-controller)](./LICENSE)

Windows 데스크톱 자동화를 위해 **ROI 기반 시각 반사 신경**과 선택적인 **고수준 시각 추론**을 결합한 안전하고 저지연인 TypeScript 제어 코어입니다.

> 이 패키지는 매 프레임을 텍스트로 바꾸거나 모든 스크린샷을 대형 모델에 보내지 않습니다. 객체, 움직임, 색상, 형태, ROI를 위한 빠른 시각 루프를 유지하고, 낯선 화면·낮은 신뢰도·행동 실패 상황만 고수준 추론 계층으로 넘깁니다.

## 주요 기능

| 계층 | 실행 시점 | 역할 |
|---|---:|---|
| **반사 계층** | 매 프레임 또는 화면 변화 시 | ROI 선택, 객체 추적, 빠른 판단, 안전한 반응 |
| **시각 인식 계층** | 변화 시 또는 낮은 빈도 | 아이콘, 객체, 도형, 색상, 상태 탐지 |
| **고수준 추론 계층** | 새 화면, 낮은 신뢰도, 실패 시 | 의미 해석, 재계획, 복구, 새 ROI 제안 |
| **안전 게이트** | 모든 입력 전 | 신뢰도, 위험도, 반복 횟수, 승인 여부 검사 |

## 왜 ROI 우선인가요?

ROI는 **관심 영역(Region of Interest)** 입니다. OCR이 아니며, 글자가 보이지 않아도 사용할 수 있습니다. ROI는 아이콘 템플릿, 객체 탐지, 세그멘테이션, 윤곽, 색상 영역, 움직임, 상대 위치 관계로 인식할 수 있습니다.

| 화면 상황 | 권장 빠른 신호 |
|---|---|
| 고정된 툴바 아이콘 | 템플릿 매칭 또는 소형 탐지 모델 |
| 움직이는 대상 | 탐지 모델과 추적기 결합 |
| 캔버스 도형 | 색상 분할, 윤곽, 세그멘테이션 |
| 작은 숫자 상태값 | 작은 ROI에 한정한 OCR 또는 숫자 분류기 |
| 처음 보는 대화상자 | 프레임 이력을 함께 사용하는 고수준 시각 추론 |

## 아키텍처

```text
프레임 소스
  └─> 반사 시각 인식(ROI, 탐지, 추적) ─> 화면 상태
         ├─ 고신뢰 반사 정책 ─> 안전 게이트 ─> 로컬 입력 브리지
         └─ 불확실/새 화면/실패 ─> 고수준 추론기 ─> 새 ROI 또는 행동
                                                    └─> 안전 게이트
```

`ReflexController`는 한 번에 하나의 제어 루프를 실행합니다. 화면 제어에서는 오래된 프레임보다 최신 시각 상태가 중요하므로, 오래된 프레임이 대기열에 쌓이는 것을 피하는 구조입니다.

## 설치

```bash
npm install roi-reflex-controller
```

> 공개 npm 배포는 준비되어 있지만 아직 게시되지 않았습니다. 그 전에는 이 저장소에서 설치하거나 소스를 직접 사용할 수 있습니다.

## 최소 예시

이 패키지는 제어 로직을 운영체제별 캡처·입력 코드와 분리하기 위해 어댑터 포트를 사용합니다.

```ts
import {
  ReflexController,
  type FrameSource,
  type ReflexVision,
  type InputExecutor,
} from "roi-reflex-controller";

const frameSource: FrameSource = {
  async nextFrame() {
    // Windows.Graphics.Capture 구현을 연결합니다.
    return { id: 1, timestampMs: Date.now(), width: 1920, height: 1080, payload: gpuTexture };
  },
};

const reflexVision: ReflexVision = {
  async observe(frame, rois) {
    // 목표와 관련된 고정·동적·추적 ROI만 탐지합니다.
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
  goal: "확인된 목표가 보일 때만 선택합니다.",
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
          reason: "목표 아이콘이 높은 신뢰도로 안정적으로 감지되었습니다.",
          expectedEvent: "confirmation_visible",
        };
      }
    },
  },
  input: {
    async execute(action) {
      // 승인된 로컬 Windows 입력 브리지를 연결합니다.
      console.log("Execute", action);
    },
  },
});

await controller.tick();
```

## 안전 모델

`ActionGate`는 화면 상태가 불확실하거나 대상 객체의 신뢰도가 낮으면 입력을 차단합니다. 고위험 행동에는 `UserConfirmation` 구현이 필요합니다. 실제 운영용 입력 어댑터는 예상한 대상 창이 포그라운드인지, 클릭 좌표가 허용 영역 안에 있는지, 재시도 한도를 넘지 않았는지도 검사해야 합니다.

안티치트 우회, 경쟁상 이득을 위한 게임 자동화, 동의 없는 원격 제어에는 이 프로젝트를 사용하지 마세요. 이 프로젝트는 명시적으로 허가받은 접근성 보조, QA 자동화, 오프라인 샌드박스, 본인이 소유하거나 제어 권한이 있는 앱의 테스트를 위해 설계되었습니다.

## Grok Vision 추론기

`GrokHighLevelReasoner`는 xAI의 Grok Vision 모델을 `POST /v1/chat/completions`로 호출하는 `HighLevelReasoner` 구현입니다. SDK 없이 `fetch`만 사용합니다.

```ts
import { GrokHighLevelReasoner, ReflexController, type GrokVisionEvidence } from "roi-reflex-controller";

const reasoner = new GrokHighLevelReasoner(); // XAI_API_KEY를 읽습니다

// FrameSource가 payload로 돌려준 것이 추론기의 증거가 됩니다.
const evidence: GrokVisionEvidence = {
  images: [{ label: "full_frame", mediaType: "image/png", dataBase64: pngBase64, detail: "high" }],
  frameWidth: 1920,
  frameHeight: 1080,
  notes: ["포그라운드 창: 설정 대화상자"],
};

const controller = new ReflexController({ goal, frameSource, reflexVision, reasoner, input });
```

목표, 현재 상태, 활성 ROI, 최근 행동 결과 5개, 이미지를 함께 보내고 장면 이름·신뢰도·사용자 확인 여부·제안 ROI·최대 한 개의 행동을 담은 JSON 하나를 요구합니다. 컨트롤러에 도달하기 전에 모든 필드를 검증합니다.

- 현재 관측에 없는 `targetObjectId`를 가리키거나, 알려진 프레임 밖의 좌표를 쓰거나, 대상·키가 필요한데 주지 않은 행동은 버립니다.
- 프레임을 벗어난 ROI, 안전하지 않은 id, 6개를 넘는 ROI는 버립니다.
- 타임아웃, 재시도 소진, 깨진 JSON, 모델 거부는 행동 없는 신뢰도 0 응답으로 끝납니다. 그러면 컨트롤러의 불확실성이 1이 되어 `ActionGate`가 입력을 차단합니다.
- 모델이 말한 위험도와 `needUserConfirmation`은 낮추지 않으며, 행동 id는 틱이 바뀌어도 같게 유지해 안전 게이트의 반복 행동 제한이 계속 동작합니다.

| 옵션 | 기본값 | 설명 |
|---|---|---|
| `apiKey` | `XAI_API_KEY` | 둘 다 없으면 생성자에서 예외 |
| `model` | `grok-4.7` | 이미지 입력을 받는 Grok 모델 |
| `timeoutMs` | `20000` | 타임아웃은 프레임이 낡으므로 재시도하지 않음 |
| `maxRetries` | `1` | 429, 5xx, 네트워크 오류만 |
| `responseFormat` | `"json_schema"` | 모델이 스키마를 거부하면 `"json_object"` |
| `maxImages` / `maxImageBytes` | `4` / `6000000` | 전송 전에 제한 |

xAI는 새 연동에 Responses API를 권장합니다. 이 어댑터는 대화 상태를 서버에 남기지 않고 추가 SDK 의존성도 두지 않으려고 상태 없는 chat completions 엔드포인트를 유지합니다. 다른 구현이 필요하면 같은 `HighLevelReasoner` 포트를 대체하면 됩니다.

합성 대화상자를 그려 Grok에 넘기고 안전 게이트가 무엇을 허용했는지 출력하는 데모:

```bash
XAI_API_KEY=... npm run example:grok
```

## Windows 어댑터 경계

이 라이브러리는 이식 가능한 제어 로직과 OS 의존 구현을 의도적으로 분리합니다.

| 포트 | 권장 Windows 구현 | 중요한 제약 |
|---|---|---|
| `FrameSource` | `Windows.Graphics.Capture`와 Direct3D 텍스처 | CPU 복사와 UI 스레드 추론을 피함 |
| `ReflexVision` | DirectML 또는 WinML 기반 소형 GPU 모델 | ROI를 작게 유지하고 탐지 사이에 객체를 추적 |
| `HighLevelReasoner` | 로컬 또는 원격 비전 언어 모델 (`GrokHighLevelReasoner` 제공) | 키 프레임, 크롭, 상태 이력만 전달 |
| `InputExecutor` | 승인된 로컬 Windows 입력 브리지 | 대상 창, 권한, 안전 정책 확인 |

## 개발

```bash
npm install
npm run check
npm test
npm run build
```

## 라이선스

[MIT](./LICENSE)
