# 제3자 고지 및 브랜드 안내 (THIRD_PARTY_NOTICES)

`CVA-Dayline` 소스 공개형 배포본에 포함된 제3자 오픈소스 자산, 선택적 런타임 바이너리 및 외부 플랫폼 로고에 대한 저작권·이용허락 고지입니다.

---

## 1. Pretendard 웹 폰트 서브셋 (SIL Open Font License 1.1)

이 배포본의 웹 뷰어(`runtime/viewer/assets/fonts/pretendard-subset/`)에는 한글 UI 가독성을 위한 경량 서브셋 폰트가 포함되어 있습니다.

- **원본 프로젝트**: [Pretendard](https://github.com/orioncactus/pretendard)
- **저작권 고지**:
  - Copyright (c) 2021, Kil Hyung-jin (<https://github.com/orioncactus/pretendard>), with Reserved Font Name `"Pretendard"`.
  - Copyright 2014-2021 Adobe (<http://www.adobe.com/>), with Reserved Font Name `"Source"`. Source is a trademark of Adobe in the United States and/or other countries.
  - Copyright (c) 2016 The Inter Project Authors (<https://github.com/rsms/inter>), with Reserved Font Name `"Inter"`.
  - Copyright 2021 The M+ FONTS Project Authors (<https://github.com/coz-m/MPLUS_FONTS>), with Reserved Font Name `"M PLUS 1"`.
- **라이선스**: SIL Open Font License, Version 1.1 (`runtime/viewer/assets/fonts/pretendard-subset/PRETENDARD-LICENSE.md` 및 전문 아래 참조)

```text
-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1. Neither the Font Software nor any of its individual components,
   in Original or Modified Versions, may be sold by itself.
2. Original or Modified Versions of the Font Software may be bundled,
   redistributed and/or sold with any software, provided that each copy
   contains the above copyright notice and this license.
3. No Modified Version of the Font Software may use the Reserved Font
   Name(s) unless explicit written permission is granted by the corresponding
   Copyright Holder.
4. The name(s) of the Copyright Holder(s) or the Author(s) of the Font
   Software shall not be used to promote, endorse or advertise any Modified
   Version, except to acknowledge the contribution(s) of the Copyright
   Holder(s) and the Author(s) or with their explicit written permission.
5. The Font Software, modified or unmodified, in part or in whole,
   must be distributed entirely under this license, and must not be
   distributed under any other license.

TERMINATION
This license becomes null and void if any of the above conditions are not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

---

## 2. 선택적 런타임 도구 — `yt-dlp` 부트스트랩 고지

- `CVA-Dayline` 배포 아카이브 자체에는 `yt-dlp` 실행 파일이 **포함되어 있지 않습니다**.
- 사용자가 `keyless` 모드 백필 또는 5단계 0MB VTT 자막 추출(`vodmatch-vtt`, `vodmatch-export --fetch-subtitles`)을 실행할 때만 공식 [yt-dlp/yt-dlp-nightly-builds](https://github.com/yt-dlp/yt-dlp-nightly-builds) 릴리즈의 `SHA2-256SUMS` 해시를 검증한 뒤 워크스페이스 외부 격리 경로(`.tools/`)에 내려받아 실행합니다.
- `yt-dlp` 본체는 원본 저장소의 Unlicense(The Unlicense) 및 동봉된 제3자 고지 조건을 따릅니다.

---

## 3. TTaem CVA 로고

- `docs/assets/cva-logo.svg` 및 뷰어 출처 표시 푸터(`#cva-dayline-attribution`)의 CVA 로고는 권리자(TTaem) 소유 자산이며, `LICENSE`(`TTaem CVA Source-Available License 1.1`)에 따라 본 소프트웨어 및 생성 페이지의 출처 표시 용도로 변경 없이 동봉·표시됩니다.

---

## 4. 대상 플랫폼 공식 로고

- **치지직(CHZZK) 한글 로고 (`docs/assets/chzzk-logo-ko.png`)**: 상표 및 저작권은 NAVER Corp.에 있습니다. [치지직 공식 로고 사용 안내](https://help.naver.com/service/23946/contents/23364?lang=ko&osType=COMMONOS)에 따라 형태·색상·비율을 변경하지 않고 지원 대상 플랫폼을 안내하는 용도로만 표시하며, 제휴·후원·공식 서비스를 의미하지 않습니다.
- **YouTube 공식 로고 (`docs/assets/youtube-logo.png`, `docs/assets/youtube-logo-dark.png`)**: 상표 및 저작권은 Google LLC에 있습니다. [YouTube 공식 브랜드 안내](https://brand.youtube/youtube-logo/)의 형태·색상·여백 기준을 유지하여 지원 대상 플랫폼을 안내하는 용도로만 표시하며, Google·YouTube와의 제휴·후원·보증 관계가 없습니다.

---

## 5. 방송 원자료 및 크리에이터 콘텐츠

방송 영상, 자막, 채팅, 썸네일 및 크리에이터 아카이브 데이터에 대한 권리는 각 권리자에게 있으며 본 코드 라이선스가 별도 이용 권리를 부여하지 않습니다.
