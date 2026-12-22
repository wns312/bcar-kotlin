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

// Ordered for the manufacturer picker. Only these local assets can be served as logos.
internal val makeLogos = linkedMapOf(
    "현대" to "hyundai",
    "기아" to "kia",
    "제네시스" to "genesis",
    "쉐보레(대우)" to "chevrolet",
    "KG모빌리티(쌍용)" to "kgm",
    "르노(삼성)" to "renault",
    "벤츠" to "mercedes-benz",
    "BMW" to "bmw",
    "아우디" to "audi",
    "테슬라" to "tesla",
    "폭스바겐" to "volkswagen",
    "렉서스" to "lexus",
    "볼보" to "volvo",
    "포르쉐" to "porsche",
    "미니" to "mini",
    "토요타" to "toyota",
    "랜드로버" to "land-rover",
    "포드" to "ford",
    "지프" to "jeep",
    "혼다" to "honda",
    "재규어" to "jaguar",
    "푸조" to "peugeot",
    "링컨" to "lincoln",
    "인피니티" to "infiniti",
    "캐딜락" to "cadillac",
    "닛산" to "nissan",
    "마세라티" to "maserati",
    "크라이슬러" to "chrysler",
    "폴스타" to "polestar",
    "피아트" to "fiat",
    "BYD(비야디)" to "byd",
    "시트로엥" to "citroen",
    "닷지" to "dodge",
    "스마트" to "smart",
    "사브" to "saab",
    "허머" to "hummer",
    "스즈키" to "suzuki",
    "GMC" to "gmc",
    "벤틀리" to "bentley",
    "미쯔비시" to "mitsubishi",
    "다이하쯔" to "daihatsu",
    "페라리" to "ferrari",
    "람보르기니" to "lamborghini",
    "롤스로이스" to "rolls-royce",
    "애스턴마틴" to "aston-martin",
    "쉐보레" to "chevrolet",
)
