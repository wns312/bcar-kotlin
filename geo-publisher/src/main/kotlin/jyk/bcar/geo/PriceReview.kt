package jyk.bcar.geo

import java.time.ZoneId
import kotlin.math.abs

private val korea = ZoneId.of("Asia/Seoul")
private val rentalPlate = Regex("""[0-9]{2,3}[하허호][0-9]{4}""")
private val PublicListing.plate get() = registrationNumber.orEmpty().filterNot(Char::isWhitespace)

// High-price models often have no peers under the source's collection ceiling.
// Require multiple signals. A rental plate alone says nothing about the contract.
private fun PublicListing.unusualRecentPrice(): Boolean {
    val checkedYear = disclosureCheckedAt?.atZone(korea)?.year ?: return false
    val year = modelYear ?: return false
    return (body == "SUV" || body == "대형차") &&
        (manufacturer == "제네시스" || rentalPlate.matches(plate)) &&
        year >= checkedYear - 3 &&
        mileageKm <= 50_000 &&
        priceManwon < 1_000
}

private data class PeerGroup(
    val name: String,
    val trim: String,
    val body: String,
    val fuel: String,
)

private fun PublicListing.peerGroup() = PeerGroup(name, trim, body, fuel)

private fun PublicListing.belowHalfMedian(peers: List<PublicListing>): Boolean {
    val year = modelYear ?: return false
    if (peers.size < 6) return false
    val ownPlate = plate
    val prices = mutableMapOf<String, Int>()
    for (peer in peers) {
        val peerYear = peer.modelYear ?: continue
        if (abs(year - peerYear) > 1 || abs(mileageKm - peer.mileageKm) > 25_000) continue
        val other = peer.plate
        if (other.isEmpty() || other == ownPlate) continue
        // Repeated offers for a single car must not inflate the reference price.
        prices.merge(other, peer.priceManwon, ::minOf)
    }
    if (prices.size < 5) return false
    val sorted = prices.values.sorted()
    val lower = sorted[(sorted.size - 1) / 2]
    val upper = sorted[sorted.size / 2]
    return 4L * priceManwon < lower.toLong() + upper
}

// Re-evaluate source prices on each publication, before seller preference or margins.
// Keep private review, source records and approval decisions intact.
internal fun screenPublicPrices(listings: List<PublicListing>): List<PublicListing> {
    val candidates = listings.filterNot { it.unusualRecentPrice() }
    val groups = candidates.filter { it.trim.isNotBlank() }.groupBy { it.peerGroup() }
    val screened = candidates.filterNot { car ->
        car.trim.isNotBlank() && car.belowHalfMedian(groups.getValue(car.peerGroup()))
    }
    println("GEO price review: recent=${listings.size - candidates.size}, belowHalfMedian=${candidates.size - screened.size}")
    return screened
}
