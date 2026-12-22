package jyk.bcar.geo

import java.time.ZoneOffset

internal const val HOME_CARD_COUNT = 12

internal data class HomeSelection(
    val featured: PublicListing?,
    val cards: List<PublicListing>,
)

// Work only with the final published catalog. The publisher verifies that 직접매도 belongs to this business.
internal fun selectPublicHome(listings: List<PublicListing>): HomeSelection {
    val year = listings.maxOfOrNull { it.verifiedAt }?.atZone(ZoneOffset.UTC)?.year ?: return HomeSelection(null, emptyList())
    val candidates = listings
        .asSequence()
        .filter { it.photos.isNotEmpty() && (it.seller["trade"] == "직접매도" || it.seller["trade"] == "매매알선") }
        .map { HomeCandidate(it, year) }
        .toList()
    val (direct, brokered) = candidates.partition { it.car.seller["trade"] == "직접매도" }
    val featured = direct.filter { it.canFeature }.maxByOrNull { it.featureScore }
        ?: brokered.filter { it.canFeature }.maxByOrNull { it.featureScore }
        ?: candidates.maxByOrNull { it.featureScore }
    val vehicles = mutableSetOf<String>()
    val models = mutableSetOf<String>()
    val brands = mutableSetOf<String>()
    val bodies = mutableSetOf<String>()
    val budgets = mutableSetOf<Int>()

    fun remember(item: HomeCandidate) {
        vehicles.add(item.vehicle)
        models.add(item.modelFamily)
        brands.add(item.car.manufacturer)
        bodies.add(item.car.body)
        budgets.add(item.budget)
    }

    fun best(pool: List<HomeCandidate>): HomeCandidate? = pool
        .asSequence()
        .filterNot { it.vehicle in vehicles }
        .maxByOrNull { item ->
            // Prefer a different model before relaxing the mix to fill the remaining slots.
            var score = item.quality
            if (item.modelFamily in models) score -= 100
            if (item.car.manufacturer !in brands) score += 3
            if (item.car.body !in bodies) score += 5
            if (item.budget !in budgets) score += 6
            score
        }

    if (featured != null) remember(featured)
    val cards = buildList {
        for (index in 0 until HOME_CARD_COUNT) {
            val item = if (index % 2 == 0) best(direct) ?: best(brokered) else best(brokered) ?: best(direct)
            if (item == null) break
            remember(item)
            add(item.car)
        }
    }
    return HomeSelection(featured?.car, cards)
}

private class HomeCandidate(
    val car: PublicListing,
    year: Int,
) {
    val vehicle = car.registrationNumber?.replace(" ", "") ?: car.id
    val modelFamily = car.manufacturer + " " + car.model
        .replaceFirst(modelPrefix, "")
        .substringBefore(' ')
        .substringBefore('(')
    val budget = (car.priceManwon / 1000).coerceAtMost(3)
    private val age = year - (car.modelYear ?: car.firstRegistration.year)
    val canFeature = car.photos.size >= 8 &&
        car.accidentStatus == AccidentStatus.NO_ACCIDENT &&
        car.hasMortgage == false &&
        car.hasSeizure == false &&
        age <= 10 &&
        car.mileageKm <= 120_000

    // Cap each contribution so a large gallery or a single low mileage reading cannot dominate.
    val quality: Int = with(car) {
        val recency = (10 - age).coerceIn(0, 10)
        val mileage = (10 - mileageKm / 10000).coerceIn(0, 10)
        val gallery = (photos.size / 2).coerceAtMost(8)
        val accident = if (accidentStatus == AccidentStatus.NO_ACCIDENT) 6 else 0
        val encumbrance = if (hasSeizure == true || hasMortgage == true) 20 else 0
        // Body and price diversity alone can put several work vehicles in the first row.
        val commercial = if (body in commercialBodies || "택시" in name) 16 else 0
        recency + mileage + gallery + accident - encumbrance - commercial
    }

    val featureScore = quality + when (car.body) {
        "중형차", "대형차" -> 3
        "SUV", "준중형차", "RV" -> 2
        else -> 0
    }

    private companion object {
        val commercialBodies = setOf("화물차", "특장차", "승합차", "버스")
        val modelPrefix = Regex("^(?:(?:더|디|올|뉴|올뉴|신형|더뉴) +)+")
    }
}
