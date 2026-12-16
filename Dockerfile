FROM mcr.microsoft.com/playwright:v1.50.0-jammy
LABEL authors="jyk"

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

USER root

RUN apt-get update && \
apt-get install -y openjdk-21-jre-headless python3-pil && \
apt-get clean && \
rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY tools/photo_thumbnail.py /app/photo_thumbnail.py
RUN /usr/bin/python3 -c 'from PIL import Image; Image.new("RGB", (8,8)).save("/tmp/probe.png")' && \
    /usr/bin/python3 -I /app/photo_thumbnail.py </tmp/probe.png >/tmp/probe.webp && \
    /usr/bin/python3 -c 'from PIL import Image; Image.open("/tmp/probe.webp").load()' && \
    unlink /tmp/probe.png && unlink /tmp/probe.webp

COPY ./app/build/libs/*.jar app.jar

ENTRYPOINT ["java","-jar","/app/app.jar"]
