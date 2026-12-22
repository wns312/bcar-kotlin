package jyk.bcar.geo

import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.Locale

internal const val THEME_PICK_COUNT = 6

// A price cap determines eligibility. The three scoring thresholds only affect ordering.
internal enum class Theme(
    val slug: String,
    val title: String,
    val buyingTip: String,
    val kind: String,
    val keyword: String,
    val budget: Int,
    val maxKm: Int?,
    val pricePoint: Int,
    val yearPoint: Int,
    val kmPoint: Int,
) {
    FIRST(
        "first-car",
        "첫차로 보는 경차",
        "첫차라면 주차할 공간의 폭과 후방 카메라 유무를 확인하고, 보험료와 초기 정비비도 예산에 넣어 보세요.",
        kind = "경차",
        keyword = "",
        budget = 1000,
        maxKm = 100_000,
        pricePoint = 750,
        yearPoint = 2019,
        kmPoint = 50_000,
    ),
    SUV(
        "weekend-suv",
        "주말 나들이 SUV",
        "자주 싣는 짐의 크기에 맞춰 트렁크 입구와 뒷좌석을 접었을 때의 공간을 비교해 보세요.",
        kind = "SUV",
        keyword = "",
        budget = 2000,
        maxKm = 100_000,
        pricePoint = 1500,
        yearPoint = 2020,
        kmPoint = 90_000,
    ),
    FAMILY(
        "family-carnival",
        "온 가족이 탈 카니발",
        "평소 함께 타는 인원과 카시트 수를 먼저 정하고, 좌석 배치와 마지막 열 뒤의 적재 공간을 살펴보세요.",
        kind = "",
        keyword = "카니발",
        budget = 3000,
        maxKm = 100_000,
        pricePoint = 2000,
        yearPoint = 2021,
        kmPoint = 60_000,
    ),
    WORK(
        "work-porter",
        "일할 때 쓰는 포터",
        "운송할 짐과 동승 인원에 따라 적재함 길이와 캡 형태를 고르세요. 업무용 차량은 주행거리와 함께 소모품 교환 이력을 확인하세요.",
        kind = "",
        keyword = "포터",
        budget = 1500,
        maxKm = null,
        pricePoint = 1350,
        yearPoint = 2021,
        kmPoint = 100_000,
    ),
    ;

    val path get() = "cars/themes/$slug/"

    val query: String
        get() {
            val filter = if (kind.isNotEmpty()) "kind=" + encode(kind) else "q=" + encode(keyword)
            return "$filter&budget=$budget" + (maxKm?.let { "&km=$it" } ?: "")
        }

    private fun encode(text: String): String = URLEncoder.encode(text, StandardCharsets.UTF_8)

    private fun priceMatch(car: PublicListing) = car.salePrice <= pricePoint

    private fun yearMatch(car: PublicListing) = (car.modelYear ?: 0) >= yearPoint

    private fun kmMatch(car: PublicListing) = car.mileageKm <= kmPoint

    fun reason(car: PublicListing): String {
        val points = buildList {
            if (priceMatch(car)) add("%,d만 원 이하".format(Locale.KOREA, pricePoint))
            if (yearMatch(car)) add("${car.modelYear}년식")
            if (kmMatch(car)) add("${kmPoint / 10000}만 km 이하")
        }
        return points.take(2).joinToString(" · ").ifEmpty { "${"%,d".format(Locale.KOREA, budget)}만 원 이하 ${kind.ifEmpty { keyword }}" }
    }

    fun matches(car: PublicListing): Boolean {
        if (car.salePrice > budget || (maxKm != null && car.mileageKm > maxKm)) return false
        if (kind.isNotEmpty()) return car.body == kind
        return keyword in "${car.name} ${car.trim} ${car.body} ${car.fuel}".filterNot(Char::isWhitespace)
    }

    // Keep the linked search and counts intact. Only recommendations are curated by use.
    fun suitsUse(car: PublicListing): Boolean = when (this) {
        FIRST -> "밴" !in car.fullName
        FAMILY -> "캠핑카" !in car.fullName.replace(" ", "")
        SUV, WORK -> true
    }

    fun score(car: PublicListing): Int = listOf(priceMatch(car), yearMatch(car), kmMatch(car)).count { it }
}

internal val PublicListing.salePrice: Long get() = sellingPriceManwon ?: priceManwon.toLong()
private val PublicListing.vehicleKey: String get() = registrationNumber?.filterNot(Char::isWhitespace) ?: id

internal data class ThemeSelection(
    val theme: Theme,
    val total: Int,
    val picks: List<PublicListing>,
)

// Never add points for dealer identity. Compare to the unboosted leader once, not pairwise
// in the comparator: pairwise tolerances would make the ordering non-transitive.
private fun PublicListing.canLeadInsteadOf(leader: PublicListing): Boolean =
    seller["trade"] == "직접매도" &&
        leader.seller["trade"] == "매매알선" &&
        name == leader.name &&
        trim.isNotBlank() &&
        trim == leader.trim &&
        body == leader.body &&
        fuel == leader.fuel &&
        modelYear != null &&
        leader.modelYear != null &&
        kotlin.math.abs(modelYear - leader.modelYear) <= 1 &&
        kotlin.math.abs(salePrice - leader.salePrice) <= 100 &&
        kotlin.math.abs(mileageKm - leader.mileageKm) <= 25_000

internal fun selectThemes(listings: List<PublicListing>): List<ThemeSelection> = Theme.entries.mapNotNull { theme ->
    val matches = listings.filter(theme::matches)
    if (matches.isEmpty()) return@mapNotNull null
    val ranked = matches
        .asSequence()
        .filter { it.photos.isNotEmpty() && it.hasSeizure != true && it.hasMortgage != true }
        .filter(theme::suitsUse)
        .map { it to theme.score(it) }
        .sortedWith(
            compareByDescending<Pair<PublicListing, Int>> { it.second }
                .thenByDescending { it.first.modelYear }
                .thenBy { it.first.salePrice }
                .thenBy { it.first.id },
        ).distinctBy { it.first.vehicleKey }
        // Membership stays the same when the user switches to an explicit sort.
        .take(THEME_PICK_COUNT)
        .toList()
    val leader = ranked.firstOrNull()
    val priority = leader?.let { (car, score) ->
        ranked.firstOrNull { it.second == score && it.first.canLeadInsteadOf(car) }
    }
    val selected = if (priority == null) ranked else listOf(priority) + (ranked - priority)
    ThemeSelection(theme, matches.size, selected.map { it.first })
}

internal fun homeRounds(themes: List<ThemeSelection>): List<List<Pair<Theme, PublicListing>>> {
    val used = mutableSetOf<String>()
    return (0 until THEME_PICK_COUNT).mapNotNull { round ->
        themes
            .mapNotNull { group ->
                group.picks
                    .getOrNull(round)
                    ?.takeIf { used.add(it.vehicleKey) }
                    ?.let { group.theme to it }
            }.takeIf { it.isNotEmpty() }
    }
}

// If no theme has recommendations, keep the catalog reachable without creating an artificial winner.
internal fun fallbackListings(listings: List<PublicListing>): List<PublicListing> {
    val commercialBodies = setOf("화물차", "특장차", "승합차", "버스")
    val vehicles = listings.sortedBy { it.body in commercialBodies || "택시" in it.name }.distinctBy { it.vehicleKey }
    val variety = vehicles.distinctBy { it.name }.take(12)
    return (variety + vehicles.take(12)).distinctBy { it.id }.take(12)
}
