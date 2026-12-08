#!/usr/bin/env python3
"""Package existing standalone builds; never rebuild or publish."""
import argparse,gzip,hashlib,io,json,pathlib,re,tarfile,zipfile,shutil
p=argparse.ArgumentParser(description=__doc__);p.add_argument('--version',required=True);p.add_argument('--dist',default='packages/cli/dist');p.add_argument('--out',default='release-artifacts');args=p.parse_args()
if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?',args.version):p.error('Invalid version')
root=pathlib.Path(__file__).resolve().parent.parent;dist=root/args.dist;out=root/args.out/args.version
out.mkdir(parents=True,exist_ok=False)
for target in ['linux-x64','linux-arm64','darwin-arm64','darwin-x64','windows-x64','windows-arm64']:
 binary='chud.exe' if target.startswith('windows') else 'chud';source=dist/f'chud-{target}'/'bin'/binary
 if not source.is_file():raise SystemExit(f'Missing existing build: {source}')
 items=[(binary,source),('LICENSE',root/'LICENSE'),('NOTICE',root/'NOTICE')]
 if target.startswith('windows'):
  with zipfile.ZipFile(out/f'chud-{args.version}-{target}.zip','w',compression=zipfile.ZIP_DEFLATED) as archive:
   for name,file in items:
    info=zipfile.ZipInfo(name,date_time=(1980,1,1,0,0,0));info.compress_type=zipfile.ZIP_DEFLATED;info.external_attr=(0o100755 if name==binary else 0o100644)<<16;archive.writestr(info,file.read_bytes())
 else:
  with (out/f'chud-{args.version}-{target}.tar.gz').open('wb') as raw,gzip.GzipFile(fileobj=raw,mode='wb',filename='',mtime=0) as compressed,tarfile.open(fileobj=compressed,mode='w') as archive:
   for name,file in items:
    info=tarfile.TarInfo(name);info.size=file.stat().st_size;info.mode=0o755 if name==binary else 0o644;info.uid=info.gid=0;info.mtime=0
    with file.open('rb') as contents:archive.addfile(info,contents)
for name in ['install.sh','install.ps1']:shutil.copyfile(root/name,out/name)
components={}
for m in re.finditer(r'"[^"\n]+":\s*\["((?:@[^"@]+/)?[^"@]+)@([^"\n]+)"',(root/'bun.lock').read_text()):
 name,version=m.groups();components[name+'@'+version]={'type':'library','name':name,'version':version,'purl':f'pkg:npm/{name.replace("@","%40",1)}@{version}'}
sbom={'bomFormat':'CycloneDX','specVersion':'1.5','version':1,'metadata':{'component':{'type':'application','name':'chud-code','version':args.version}},'components':sorted(components.values(),key=lambda c:(c['name'],c['version']))}
(out/f'chud-{args.version}.sbom.cdx.json').write_text(json.dumps(sbom,indent=2)+'\n')
(out/'SHA256SUMS').write_text(''.join(f'{hashlib.file_digest(file.open("rb"),"sha256").hexdigest()}  {file.name}\n' for file in sorted(out.iterdir()) if file.is_file()))
print(f'Packaged six existing targets, installers and SBOM in {out}')
