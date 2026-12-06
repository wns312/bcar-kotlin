plugins {
    kotlin("jvm")
    application
}

dependencies {
    implementation(kotlin("reflect"))
    implementation("com.fasterxml.jackson.module:jackson-module-kotlin:2.19.0")
}

application {
    mainClass.set("jyk.bcar.geo.MainKt")
}
