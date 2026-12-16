package jyk.bcar.repository

import jyk.bcar.domain.Car

fun interface DraftCarRepository {
    /** 목록 전체를 비교한 다음 변경분만 반영한다. key는 차량번호다. */
    suspend fun reconcileDrafts(collected: Map<String, Car>): Int
}
