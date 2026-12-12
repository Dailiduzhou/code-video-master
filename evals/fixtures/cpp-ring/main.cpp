#pragma once
#include <algorithm>
#include <memory>
#include <optional>

/* 环形缓冲区：定长、零分配。
   线程安全由调用方保证。 */
template <typename T, std::size_t N>
class RingBuffer {
public:
    constexpr explicit RingBuffer(T fill = T{}) noexcept
        : data_(std::make_unique<T[]>(N)) {
        std::fill_n(data_.get(), N, fill);
    }

    template <typename... Args>
    bool emplace(Args&&... args) {
        if (size_ == N) return false;
        data_[tail_] = T{std::forward<Args>(args)...};
        tail_ = (tail_ + 1) % N, ++size_;
        return true;
    }

    auto pop() -> std::optional<T> {
        if (size_ == 0) return std::nullopt;
        T out = std::move(data_[head_]);
        head_ = (head_ + 1) % N, --size_;
        return out;
    }

private:
    std::unique_ptr<T[]> data_;
    std::size_t head_ = 0, tail_ = 0, size_ = 0;
};