# Thư mục chứa file dữ liệu thô Thái Lan (`data/raw/`)

Đặt các file tải về từ cổng dữ liệu mở Thái Lan vào thư mục này theo đúng tiền tố tên file, sau đó chạy **1 lệnh duy nhất** từ thư mục `App/accesspath-backend`:

```powershell
.\scripts\sync-thai-data.ps1
```

Script sẽ tự động:
1. Kéo dữ liệu **OpenStreetMap (Overpass)** cho cả `huamak` và `suvarnabhumi`.
2. Lọc các file bên dưới theo khung tọa độ của 2 campus (`±0.01°`), chuẩn hóa cột tiếng Thái/Anh sang định dạng AccessPath và lưu bản trung gian ở `data/prepared/`.
3. Nạp toàn bộ vào **`.path-data/`** (`--save`) **và MongoDB `pathSnapshots`** (`--mongo` nếu `.env` có `MONGODB_URI`).

> Để backend đọc từ MongoDB khi chạy app, đặt `PATH_DATA_STORE=mongo` trong `App/accesspath-backend/.env`.

---

## Danh sách file cần tải đặt vào `data/raw/`

| Tên file đặt trong `data/raw/` | Nguồn dữ liệu Thái Lan | Link tải | Campus phủ |
|---|---|---|---|
| `traffy-bangkok.csv` | **Traffy Fondue Bangkok** (vỉa hè hỏng, hàng rong, vật cản, ngập, thiếu đèn) | [bangkok.traffy.in.th](https://bangkok.traffy.in.th) (nút `↓ CSV`) hoặc Kaggle `bangkok_traffy.csv` | Hua Mak |
| `crosswalk-bangkok.csv` *(hoặc `.geojson`)* | **Bangkok Crosswalk** (vạch qua đường 50 quận) | [data.go.th/dataset/crosswalk_50](https://data.go.th/dataset/crosswalk_50) | Hua Mak |
| `flood-bangkok.csv` *(hoặc `.geojson`)* | **Bangkok Flood Risk** (điểm rủi ro ngập lịch sử) | [data.go.th/dataset/flood_risk](https://data.go.th/dataset/flood_risk) hoặc [BKK Risk Map](https://cpudapp.bangkok.go.th/riskbkk/) | Hua Mak |
| `goodwalk-bangkok.geojson` *(hoặc `.csv`)* | **GoodWalk / The Urbanis** (chỉ số đi bộ, đèn đường, hạ tầng) | [urbandata.theurbanis.com](https://urbandata.theurbanis.com/) | Hua Mak |
| `survey-suvarnabhumi.csv` | **Khảo sát thực địa Suvarnabhumi** (20–30 điểm thật) | Sao chép từ `../survey-template.csv` | Suvarnabhumi |
| `survey-huamak.csv` | **Khảo sát thực địa Hua Mak** *(tùy chọn)* | Sao chép từ `../survey-template.csv` | Hua Mak |

## Tùy chọn khi chạy `sync-thai-data.ps1`

```powershell
# Chỉ lưu file cục bộ (.path-data), không ghi MongoDB:
.\scripts\sync-thai-data.ps1 -LocalOnly

# Bỏ qua bước gọi Overpass OSM (khi chạy offline chỉ nạp file trong data/raw/):
.\scripts\sync-thai-data.ps1 -SkipOsm

# Giữ cả các ticket Traffy Fondue đã hoàn thành (เสร็จสิ้น) để phân tích lịch sử:
.\scripts\sync-thai-data.ps1 -IncludeFinishedTraffy
```
