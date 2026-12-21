"""Compare only the deployed application layers for two known Batch pulls, logging no file bodies or download URLs."""
from pathlib import Path
import os, subprocess
import boto3, hashlib, io, json, re, tarfile, tempfile, zipfile
from urllib.request import urlopen
from urllib.parse import urlsplit
repo="bcar-prod"
ecr=boto3.client("ecr",region_name="ap-northeast-2")
def only_read(model,**kwargs):
    if model.name not in ("DescribeImages","BatchGetImage","GetDownloadUrlForLayer"):
        raise ValueError("read only")
ecr.meta.events.register("before-call.ecr",only_read)
def digest(blob):return hashlib.sha256(blob).hexdigest()
def application(l):
    result=ecr.get_download_url_for_layer(repositoryName=repo, layerDigest=l['digest'])
    u=result['downloadUrl']
    assert urlsplit(u).scheme=="https" and urlsplit(u).hostname.endswith(".amazonaws.com")
    assert 10000<l['size']<800_000_000
    with tempfile.TemporaryFile() as buf, urlopen(u,timeout=60) as r:
        d=hashlib.sha256()
        while chunk:=r.read(1024*1024):
            d.update(chunk)
            buf.write(chunk)
            assert buf.tell()<=l['size']
        assert buf.tell()==l['size'] and "sha256:"+d.hexdigest()==l['digest']
        buf.seek(0)
        with tarfile.open(fileobj=buf,mode='r|*') as tar:
            for item in tar:
                if item.name.lstrip("./")=="app/app.jar" and item.isfile():
                    return tar.extractfile(item).read()
    raise ValueError("no jar")
def scan(prefix):
    match=[im["imageDigest"] for im in available if im["imageDigest"][7:].startswith(prefix)]
    if len(match)!=1:
        print('HIST no manifest',prefix)
        return
    item=ecr.batch_get_image(repositoryName=repo,imageIds=[{"imageDigest":match[0]}])
    if not item.get("images"):
        print("HIST missing",prefix)
        return
    manifest=json.loads(item["images"][0]["imageManifest"])
    layer=manifest["layers"][-1]
    print("HIST layer", prefix, layer['digest'][7:19],layer['size'],flush=True)
    app=application(layer)
    libs, classes = {}, {}
    tmp=tempfile.TemporaryDirectory()
    root=Path(tmp.name)
    with zipfile.ZipFile(io.BytesIO(app)) as archive:
        for name in archive.namelist():
            if name.startswith("BOOT-INF/classes/") and name.endswith(".class"):
                classes[name.removeprefix("BOOT-INF/classes/")]=digest(archive.read(name))
            if not name.startswith("BOOT-INF/lib/") or not name.endswith(".jar"):
                continue
            filename=name.split("/")[-1]
            assert re.fullmatch(r"[a-zA-Z0-9._+-]+.jar",filename)
            (root/filename).write_bytes(archive.read(name))
            if not filename.startswith(("core-0.","infrastructure-0.")):
                libs[filename]=digest(archive.read(name))
                continue
            with zipfile.ZipFile(io.BytesIO(archive.read(name))) as nested:
                for path in nested.namelist():
                    if path.endswith(".class") and path.startswith("jyk/bcar/"):
                        classes[path]=digest(nested.read(path))
    print("HIST JAR", prefix, "dependencies",len(libs),"classes",len(classes),
          'draft classes',sum("draft" in k.lower() for k in classes),
          'jsoup', [k for k in libs if re.fullmatch(r"jsoup-[0-9.]+.jar",k)])
    jdk=Path(os.environ["JAVA_HOME_21_X64"])/"bin"
    cp=os.pathsep.join(str(v) for v in root.glob("*.jar"))
    process=subprocess.run([str(jdk/"java"),"--class-path",cp,str(Path("tools/Replay.java").resolve())],
        env={"PATH":str(jdk)+":/usr/bin:/bin","LANG":"C.UTF-8","HOME":str(root)},cwd=root,timeout=40,
        stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    results=[line for line in process.stdout.splitlines() if re.fullmatch(r"bytes=[a-zA-Z0-9 _=\-]+",line)]
    print('HIST local replay',prefix,'exit',process.returncode,'lines',len(results),flush=True)
    for line in results:print('HIST',prefix,line)
    if process.returncode:
        print("HIST failure type",re.findall(r"[a-zA-Z0-9.]+(?:Error|Exception)",process.stderr)[:3])
    tmp.cleanup()
    return libs,classes
def diff(a,b):return sorted(k for k in a.keys()|b.keys() if a.get(k)!=b.get(k))
try:
    available=ecr.describe_images(repositoryName=repo)["imageDetails"]
    old,new=scan("2082bbf930a9"),scan("26a2e833f633")
    if old and new:
        print("HIST DIFFERENCE libraries",len(diff(old[0],new[0])))
        changed=diff(old[1],new[1])
        print("HIST DIFFERENCE classes",len(changed))
        print("HIST changed top level",sorted({k.split("/")[-1].split("$")[0].split(".")[0] for k in changed if re.fullmatch(r"[a-zA-Z0-9_./$]+",k)})[:32])
        print("HIST exact changed names", [k.split("/")[-1] for k in changed if re.fullmatch(r"[a-zA-Z0-9_./$]+",k)])
        targets=["CollectDraftCarList","DraftExtractor","PlaywrightDraftCarSource","CharSet","CollectDraftJob","WebClientConfig","DynamoDbDraftReconciler","SourceAdminLogin","CollectDraftCarSearchRange"]
        for name in targets:
            keys=[k for k in old[1] if k.split("/")[-1].split(".")[0].split("$")[0]==name]
            print("HIST CLASS",name,len(keys),bool(keys) and all(old[1][k]==new[1].get(k) for k in keys))
except Exception as ex:
    print("HIST unavailable",type(ex).__name__,getattr(ex,"response",{}).get("Error",{}).get("Code"))
    raise SystemExit(1)
