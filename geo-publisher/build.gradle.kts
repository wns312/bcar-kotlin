plugins {
    kotlin("jvm")
    application
}

dependencies {
    implementation(kotlin("reflect"))
    implementation("com.fasterxml.jackson.module:jackson-module-kotlin:2.19.0")
    implementation("org.jsoup:jsoup:1.21.2")
}

application {
    mainClass.set("jyk.bcar.geo.MainKt")
}
