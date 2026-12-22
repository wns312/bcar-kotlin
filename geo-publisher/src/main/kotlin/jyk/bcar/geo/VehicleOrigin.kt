package jyk.bcar.geo

import java.util.Locale

// Search uses the Korean market's manufacturer groups. Unlike the pricing fallback,
// an unrecognized manufacturer must not be advertised as a domestic vehicle.
internal fun vehicleOrigin(manufacturer: String): String = when (manufacturer.uppercase(Locale.ROOT).replace(" ", "")) {
    "현대", "현대자동차", "기아", "기아자동차", "제네시스", "쌍용", "KG모빌리티", "KG모빌리티(쌍용)", "KGM",
    "삼성", "르노(삼성)", "르노삼성", "르노코리아", "르노코리아(삼성)", "대우", "쉐보레", "쉐보레(대우)", "한국GM",
    "대창모터스", "대우버스", "타타대우", "세보모빌리티(캠시스)", "스마트이브이", "한국상용트럭", "한국쓰리축",
    "한국특장기술", "한국특장차", "한국메리트", "디피코", "대창모터스(루트17)",
    -> "domestic"
    "렉서스", "벤츠", "메르세데스-벤츠", "메르세데스벤츠", "아우디", "미니", "MINI", "테슬라", "포드", "캐딜락",
    "푸조", "지프", "포르쉐", "혼다", "링컨", "도요타", "토요타", "벤틀리", "BMW", "크라이슬러", "랜드로버",
    "로버", "닛산", "볼보", "폭스바겐", "인피니티", "시트로엥", "재규어", "쯔더우(쎄미시스코)", "피아트",
    "폴스타", "BYD", "비야디", "스마트", "마세라티", "페라리", "람보르기니", "롤스로이스", "애스턴마틴", "맥라렌",
    "BYD(비야디)", "닷지", "사브", "허머", "스즈키", "GMC", "비스너", "볼보상용", "북기은상", "미쯔비시", "미쓰비시",
    "아드리아", "신위안(제이스모빌리티)", "다이하쯔", "다이하츠",
    -> "imported"
    else -> ""
}
