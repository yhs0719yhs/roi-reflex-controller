# roi-reflex-controller

[![npm](https://img.shields.io/npm/v/roi-reflex-controller)](https://www.npmjs.com/package/roi-reflex-controller)
[![license](https://img.shields.io/npm/l/roi-reflex-controller)](./LICENSE)

**글자가 없고 접근성 정보도 없는 동적 화면**을 위한, 저지연 ROI 반사 루프와 선택적 고수준 시각 추론을 결합하는 TypeScript 제어 코어입니다.

> 이 패키지는 화면을 매 프레임 언어로 해석하지 않습니다. 먼저 객체·색상·형태·움직임을 ROI 단위로 빠르게 처리하고, 화면이 낯설거나 불확실할 때만 비전 언어 모델 또는 앱별 계획기에 증거를 전달합니다.

## 언제 쓰나요?

| 상황 | 적합성 | 권장 구성 |
|---|---|---|
| 텍스트 없는 캔버스·그래픽 UI | 높음 | 객체 탐지/세그멘테이션 + 추적 |
| 반복적인 아이콘·도형 조작 | 높음 | 템플릿 매칭 + 반사 정책 |
| 동적 상태바·미니맵·HUD | 높음 | 고정 ROI + 변화 감지 |
| 문서·폼 입력 | 보통 | ROI OCR 또는 접근성 API 병행 |
| 처음 보는 팝업·복합 목표 | 높음 | 고수준 추론기를 예외 경로로 연결 |

## 아키텍처

```text
Frame source
  └─> Reflex vision (ROI, detection, tracking) ─> Screen state
         ├─ high-confidence fast policy ─> Action gate ─> Local input bridge
         └─ uncertain / new / failed state ─> High-level reasoner ─> New ROI or action
                                                    └─> Action gate
```

`ReflexController`는 프레임 대기열을 무한히 쌓지 않습니다. 최신 화면이 중요한 인터랙티브 제어에서는 과거 프레임보다 최신 상태가 더 안전하므로, 호출자가 하나의 빠른 루프에서 `tick()`을 호출하도록 설계되어 있습니다.

## 설치

```bash
npm install roi-reflex-controller
```

## 최소 예시

아래 예시는 포트(어댑터) 기반 API를 보여줍니다. 실제 Windows 화면 캡처·GPU 전처리·입력 주입은 각 환경에서 제공해야 합니다.

```ts
import {
  ReflexController,
  type FrameSource,
  type ReflexVision,
  type InputExecutor,
} from "roi-reflex-controller";

const frameSource: FrameSource = {
  async nextFrame() {
    // Windows.Graphics.Capture 기반 구현을 연결합니다.
    return { id: 1, timestampMs: Date.now(), width: 1920, height: 1080, payload: gpuTexture };
  },
};

const reflexVision: ReflexVision = {
  async observe(frame, rois) {
    // 고정 ROI, 변화 ROI, 추적 ROI에서 객체를 탐지합니다.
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
      // 승인된 로컬 Windows 입력 브리지에만 연결합니다.
      console.log("Execute", action);
    },
  },
});

await controller.tick();
```

## 세 계층의 역할

| 계층 | 호출 시점 | 역할 | 권장 기술 |
|---|---:|---|---|
| 반사 계층 | 매 프레임 또는 변화 시 | 변화 감지, ROI 선택, 객체 추적, 즉시 행동 | GPU 전처리, 템플릿, 탐지기, 추적기 |
| 중간 시각 계층 | 10–30Hz 또는 필요 시 | 객체·아이콘·도형·상태 분류 | 경량 탐지/세그멘테이션 모델 |
| 고수준 추론 | 새 화면, 실패, 낮은 신뢰도 시 | 의미 해석, ROI 재발견, 계획·복구 | 비전 언어 모델 또는 앱별 플래너 |

## 안전 원칙

기본 `ActionGate`는 시각 상태가 불확실하거나 대상 객체의 신뢰도가 낮으면 입력을 차단합니다. 고위험 행동은 `UserConfirmation`을 제공하지 않으면 실행되지 않습니다. 실제 입력 어댑터는 **예상한 대상 창이 포그라운드인지**, **좌표가 승인된 ROI 안에 있는지**, **재시도 한도를 넘지 않았는지**를 추가로 검증해야 합니다.

온라인 게임의 경쟁상 이득을 위한 자동화, 안티치트 우회, 동의 없는 원격 제어에는 사용하지 마세요. 이 프로젝트는 본인이 소유·관리하거나 명시적으로 허가받은 접근성 보조, QA 자동화, 오프라인 샌드박스 및 그래픽 앱 테스트에 사용하도록 설계되었습니다.

## Windows 운영 어댑터

이 라이브러리는 OS 의존 코드와 제어 로직을 분리합니다. 성능을 목표로 한다면 다음 포트를 구현하세요.

| 포트 | Windows 권장 구현 | 주의 사항 |
|---|---|---|
| `FrameSource` | `Windows.Graphics.Capture` + Direct3D 텍스처 | CPU 복사와 UI 스레드 연산을 피함 |
| `ReflexVision` | Direct3D/DirectML 또는 WinML 기반 경량 추론 | ROI를 작게 유지하고 객체를 추적 |
| `HighLevelReasoner` | 로컬/원격 비전 언어 모델 | 키 프레임, 크롭, 상태 이력만 전달 |
| `InputExecutor` | 승인된 로컬 Windows 입력 브리지 | 대상 창·권한·안전 정책을 확인 |

## API 개요

- `ReflexController`: 한 번의 캡처·관찰·판단·행동 루프를 실행합니다.
- `ReflexPolicy`: 고신뢰 장면에서 고수준 모델 없이 행동을 제안합니다.
- `HighLevelReasoner`: 낯선 장면, 실패 또는 불확실성에서 새 ROI·상태·행동을 제안합니다.
- `ActionGate`: 신뢰도, 반복 횟수, 위험도에 따라 행동을 제한합니다.
- `RoiRegistry`: 고정·동적·추적·추론 기반 ROI의 수명주기를 관리합니다.

## 개발

```bash
npm install
npm run check
npm test
npm run build
```

## 라이선스

[MIT](./LICENSE)
