# 차량별 성능·상태점검기록부 출처와 보관

차량 상세에서 보여줄 문서는 등록된 자동차성능·상태점검자가 해당 차량을 점검하여 발급한 **중고자동차 성능·상태점검기록부**다. 자동차관리법 시행규칙 제120조의 별지 제82호서식을 기준으로 문서 종류와 발급자를 확인한다. 국가법령정보센터의 빈 서식은 항목과 문서 형식을 확인하는 자료로 사용한다. [자동차관리법 시행규칙 제120조](https://www.law.go.kr/%EB%B2%95%EB%A0%B9/%EC%9E%90%EB%8F%99%EC%B0%A8%EA%B4%80%EB%A6%AC%EB%B2%95%EC%8B%9C%ED%96%89%EA%B7%9C%EC%B9%99/%EC%A0%9C120%EC%A1%B0) · [별지 제82호서식](https://www.law.go.kr/LSW/flDownload.do?flSeq=169980013)

## 원천과 확인 범위

- 현재 수집기는 상세 HTML의 점검 영역에 있는 iframe의 `src`를 그대로 저장하며, 점검 영역을 찾지 못하면 상세의 첫 iframe 참조를 저장한다. 활성 운영 차량 30대의 저장값을 읽기 전용으로 점검했다. 30개 모두 `ck.carmodoo.com`의 HTTPS URL이며 쿼리 매개변수가 있고 알려진 파일 확장자가 없었다. 차량번호, 전체 주소, 쿼리 값, 응답 본문은 내보내지 않았다. 운영 기록부 수집 잡은 카모두가 이 주소에서 제공하는 인쇄 HTML 원문을 확인해 보관한다. 카모두는 등록된 점검자의 기록을 표시한다고 설명한다. [카모두 회사 소개](https://carmodoo.com/company/company.html)
- 자동차365의 매매용차량 신속조회에서 성능점검기록부를 확인할 수 있다. 통합이력 조회 범위와 소유자 동의는 자동차365의 대상별 안내를 따른다. 국토교통부 자동차 종합정보 API는 제3자 소유자 동의를 전제로 점검 정보 항목을 제공한다. 공개 안내에서 발급 원본 파일을 영구 조회하는 API나 파일 재게시 권한은 확인되지 않았다. [자동차365 매매용차량 신속조회](https://www.car365.go.kr/ccpt/schdcar/trde/trdeThingView.do?_menuId=M630404000) · [자동차365 통합이력 안내](https://www.car365.go.kr/ccpt/schdcar/unityhstry/utztnGuidanceView.do?_menuId=M630202000&moblYn=Y) · [국토교통부 자동차 종합정보 API](https://www.data.go.kr/data/15071233/openapi.do)
- 발급기관별 조회를 교차 확인에 사용할 수 있다. 한국자동차진단보증협회는 차량 등록번호와 점검기록부 번호를 요구하며 조회 기간을 1년으로 안내한다. 한국자동차공정정보협회도 차량 등록번호와 점검기록부 번호로 자체 발급 기록을 확인한다. [한국자동차진단보증협회 조회](https://www.kaiwa.org/service) · [한국자동차공정정보협회 조회](https://www.afia.or.kr/openyard/carinfo)

## R2 보관과 GEO 표시

1. 기록부 수집 잡은 카모두 인쇄 페이지의 별지 제82호와 차량번호를 확인하고, 원본 응답 바이트를 비공개 R2의 `inspection/sha256/`에 저장한다. DynamoDB는 차량번호, 원천 매물번호, 원천 주소, 수집 시각, 형식과 SHA-256을 기록한다. HTML 기록부의 열람 ZIP도 같은 방식으로 저장한다.
2. GEO 입력 준비 단계는 활성 차량의 현재 매물번호와 기록부 주소에 일치하는 최신 원본 보관 기록을 찾아 R2의 바이트와 SHA-256을 확인한다. 열람 ZIP은 내부 원문 해시가 같은 원본에 대응할 때 사용한다. GEO는 일치하는 기록부를 별도의 건별 승인 입력 없이 해당 차량 상세에 표시한다.
3. 열람 ZIP이 있으면 GEO가 제공하는 격리된 뷰어에서 저장 당시 문서를 볼 수 있다. 운영과 비공개 검토 사이트는 현재 원본에 맞는 ZIP 열람 화면만 표시한다. HTML 단독 보관, ZIP 손상·불일치 또는 열람 화면 생성 실패 시 차량은 유지하고 기록부 영역을 숨긴다. 아래 로컬 카탈로그 출력은 원문 확인을 위한 별도 경로다.
4. 사이트 생성 결과에는 원천 URL, AWS·R2 자격증명과 보관 키를 출력하지 않는다. 온라인에 공개하는 차량 선정과 사이트 배포는 기존 GEO 설정을 따른다.

## 입력 연결

비공개 차량 카탈로그를 만드는 쪽에서 각 활성 매물에 `sourceListingId`와 `sourceVehicleNumber`를 채운다. `sourceListingId`는 `thebestcar:<원천 매물번호>` 형식이다. 다음 명령은 DynamoDB와 R2를 읽어 카탈로그에 기록부 보관 참조를 붙인다. 차량번호는 준비된 카탈로그에서 제거한다.

```sh
python3 tools/geo_attach_inspection_archives.py /private/catalog.json /private/assets /private/catalog-with-reports.json
./gradlew :geo-publisher:run --args='/private/catalog-with-reports.json /private/assets /private/new-site'
```

준비 단계는 실행 환경의 AWS 자격증명과 기존 `bcar-prod-asset-r2` 시크릿을 사용한다. 사이트 생성기는 독립적으로 로컬 파일 해시를 다시 검증한다. 이미 페이지 이미지로 변환한 기록부 카탈로그도 매물 식별자와 페이지 체크섬이 맞으면 표시한다.
