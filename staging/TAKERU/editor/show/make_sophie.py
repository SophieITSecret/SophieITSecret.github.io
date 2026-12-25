# 使い方：python make_sophie.py <S-174 の3枚がある提出箱> <書き出す所>　（2026-12-25 T。S-175）
# S-175：描き分け3枚（S-174）から、組み場用の ソフィー_真ん中_閉/半/開/まばたき.png を作る
import sys, numpy as np
from PIL import Image, ImageFilter
src, out = sys.argv[1], sys.argv[2]
P = src + '/A-20261225-S-174_アナウンサーソフィー_'
A = [np.asarray(Image.open(P + n + '.png').convert('RGB')).astype(np.float32) for n in ('口開け_あ', '口半開き', '目閉じ_まばたき')]
op, hf, ey = A
H, W = op.shape[:2]

def soft(mask, grow, blur):
    m = Image.fromarray((mask * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(grow)).filter(ImageFilter.GaussianBlur(blur))
    return np.asarray(m).astype(np.float32)[..., None] / 255

def zone(other, y0, y1):   # 顔のその帯で違う所だけ（少し広げてぼかす）
    d = np.abs(op - other).max(axis=2) > 25
    z = np.zeros_like(d); z[y0:y1, 230:580] = d[y0:y1, 230:580]
    return soft(z.astype(np.float32), 25, 6)

eyes, mouth = (260, 405), (405, 560)
def mix(base, other, m): return base * (1 - m) + other * m
img = {
  '開': op,
  '半': mix(op, hf, zone(hf, *mouth)),
  'まばたき': mix(op, ey, zone(ey, 230, 560)),
  '閉': mix(op, ey, zone(ey, *mouth)),   # 口開けの目＋目閉じの絵の口
}
# 切り抜きの形（4枚共通）：外の縁からつながっている真っ黒（0〜3）だけを地とみなす（眉や輪郭の黒い線は残す）
from PIL import ImageDraw
mx = op.max(axis=2)
m = Image.fromarray(np.where(mx <= 3, 255, 0).astype(np.uint8)).copy()
for x in range(W):
    for y in (0, H - 1):
        if m.getpixel((x, y)) == 255: ImageDraw.floodfill(m, (x, y), 128)
for y in range(H):
    for x in (0, W - 1):
        if m.getpixel((x, y)) == 255: ImageDraw.floodfill(m, (x, y), 128)
bg = np.asarray(m) == 128
a_img = Image.fromarray(np.where(bg, 0, 255).astype(np.uint8)).filter(ImageFilter.MinFilter(3)).filter(ImageFilter.GaussianBlur(0.8))
alpha = np.asarray(a_img).astype(np.float32) / 255
print('地の割合', round(float(bg.mean()), 3))
# 縁の紫のにじみ：赤と青が緑より強い所を髪の色（茶の暗い色）に寄せる
def defringe(c):
    r, g, b = c[..., 0], c[..., 1], c[..., 2]
    pur = np.clip((np.minimum(r, b) - g - 10) / 30, 0, 1)[..., None]
    lum = (0.3 * r + 0.59 * g + 0.11 * b)[..., None]
    hair = np.concatenate([lum * 1.08, lum * 0.95, lum * 0.85], axis=2)
    return c * (1 - pur) + hair * pur
TH, TOP = 930, 150
nw = round(W * TH / H)
for k, c in img.items():
    c = defringe(c)
    rgba = np.dstack([c, alpha * 255]).clip(0, 255).astype(np.uint8)
    p = Image.fromarray(rgba, 'RGBA').resize((nw, TH), Image.LANCZOS)
    can = Image.new('RGBA', (1920, 1080), (0, 0, 0, 0)); can.paste(p, (960 - nw // 2, TOP))
    can.save(out + '/ソフィー_真ん中_' + k + '.png')
    print(k, can.getbbox())
