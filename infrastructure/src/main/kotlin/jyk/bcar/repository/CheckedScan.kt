package jyk.bcar.repository

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import software.amazon.awssdk.core.exception.Crc32MismatchException
import software.amazon.awssdk.core.exception.SdkClientException
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.ScanResponse
import kotlin.random.Random

/** Re-read only the rejected page at the same cursor. Never accept a partial scan. */
internal suspend fun DynamoDbClient.scanChecked(request: ScanRequest, onRetry: (Int) -> Unit): ScanResponse {
    var attempt = 1
    while (true) {
        currentCoroutineContext().ensureActive()
        try {
            return scan(request)
        } catch (ex: SdkClientException) {
            if (attempt >= 3 || generateSequence<Throwable>(ex) { it.cause }.none { it is Crc32MismatchException }) throw ex
            onRetry(attempt)
            delay(Random.nextLong(100L * attempt, 200L * attempt + 1))
            attempt++
        }
    }
}
