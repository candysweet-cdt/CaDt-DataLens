// suggestion_reviews.go：只存用户主动标注的样本；按预测请求去重，改评和行为更新不累加统计。
// 白名单重新编码，不保存会话、来源回复、账号、配置或实际发送文本。
package usagestats

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"
)

type suggestionReview struct {
	ID          string `json:"id"`
	Ts          int64  `json:"ts"`
	ShownAt     int64  `json:"shownAt"`
	RatedAt     int64  `json:"ratedAt"`
	AdoptedAt   int64  `json:"adoptedAt"`
	OutcomeAt   int64  `json:"outcomeAt"`
	Reason      string `json:"reason"`
	Text        string `json:"text"`
	Model       string `json:"model"`
	SourceModel string `json:"sourceModel"`
	Target      string `json:"target"`
	Protocol    string `json:"protocol"`
	Policy      string `json:"policy"`
	ModelMs     int64  `json:"modelMs"`
	Style       bool   `json:"style"`
	Behavior    bool   `json:"behavior"`
	Adaptive    bool   `json:"adaptive"`
	Truncated   bool   `json:"truncated"`
	Surface     string `json:"surface"`
	Outcome     string `json:"outcome"`
	SentChars   int    `json:"sentChars"`
	SharedChars int    `json:"sharedChars"`
}

func writeSuggestionReview(in RecordInput) error {
	r := in.Review
	if r == nil || !strings.HasPrefix(r.ID, "ai-predict-") || len(r.ID) > 128 || len(r.ID) <= len("ai-predict-") {
		return errors.New("无效的预测标识")
	}
	if in.SuggestionEvent == "unreview" {
		return withDB(func(db *sql.DB) error {
			_, err := db.Exec(`DELETE FROM suggestion_reviews WHERE request_id=?`, r.ID)
			return err
		})
	}
	switch r.Reason {
	case "exact", "close", "intent", "repeat", "voice", "verbose", "unneeded":
	default:
		return errors.New("未知预测评价")
	}
	switch r.Outcome {
	case "shown", "adopted", "dismissed", "direct", "edited", "abandoned", "other":
	default:
		return errors.New("未知预测行为")
	}
	if r.Ts <= 0 || r.ShownAt < r.Ts || r.RatedAt < r.ShownAt || r.ModelMs < 0 ||
		(r.Target != "source" && r.Target != "helper") || (r.Surface != "panel" && r.Surface != "side") ||
		strings.TrimSpace(r.Text) == "" || utf8.RuneCountInString(r.Text) > 80 || len(r.Model) > maxModelNameLen ||
		len(r.SourceModel) > maxModelNameLen || len(r.Protocol) > maxProviderLen || len(r.Policy) > 160 ||
		r.SharedChars < 0 || r.SharedChars > 80 || r.SentChars < r.SharedChars {
		return errors.New("无效的预测评价数据")
	}
	data, err := json.Marshal(r)
	if err != nil {
		return err
	}
	return withDB(func(db *sql.DB) error {
		_, err := db.Exec(`INSERT INTO suggestion_reviews VALUES(?,?,?) ON CONFLICT(request_id) DO UPDATE SET payload=excluded.payload`, r.ID, r.Ts, string(data))
		return err
	})
}

func readSuggestionReviews(tx *sql.Tx, win rangeWindow, nowMs int64) ([]suggestionReview, error) {
	start := win.startDay.UnixMilli()
	if win.rolling {
		start = win.startMs
	}
	rows, err := tx.Query(`SELECT payload FROM suggestion_reviews WHERE ts BETWEEN ? AND ? ORDER BY ts DESC,request_id`, start, nowMs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var reviews []suggestionReview
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			return nil, err
		}
		var r suggestionReview
		if err := json.Unmarshal([]byte(payload), &r); err != nil {
			return nil, err
		}
		reviews = append(reviews, r)
	}
	return reviews, rows.Err()
}
